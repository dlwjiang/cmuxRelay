import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  CmuxSocketAuthError,
  CmuxSocketClient,
  CmuxSocketRateLimitError,
  CmuxSocketTransportError,
  CmuxSocketUnsupportedError,
  parseEventFrameRecord,
} from './cmux-socket.ts';
import type { AppConfig } from './config.ts';
import { sharedProcessLimiter, type LimiterPriority } from './limiter.ts';
import {
  AmbiguousMutationError,
  type AgentActivityState,
  type AgentInfo,
  type CmuxClient,
  type CmuxEventFrame,
  type HealthErrorCode,
  type HealthStatus,
  type LogEntry,
  type NewWorkspaceOptions,
  type NotificationItem,
  type ReadScreenOptions,
  type ScreenSnapshot,
  type SendKeyOptions,
  type SendTextOptions,
  type SidebarMetadata,
  type StateSnapshot,
  type StatusPill,
  type SurfaceSummary,
  type WorkspaceSummary,
} from './types.ts';

const META_CACHE_TTL_MS = 60_000;
const HEALTH_CACHE_TTL_MS = 10_000;
const SIDEBAR_CACHE_TTL_MS = 60_000;
const GEOMETRY_CACHE_TTL_MS = 15_000;
const GEOMETRY_POLL_TTL_MS = 4_000;
const GEOMETRY_MISS_TTL_MS = 4_000;
const GEOMETRY_ERROR_BACKOFF_MS = 5_000;
const SOCKET_RETRY_BACKOFF_MS = 15_000;
const SIDEBAR_CONCURRENCY = 4;
const DEFAULT_MAX_STDOUT_BYTES = 256 * 1024;
const SCREEN_MAX_STDOUT_BYTES = 384 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_EVENT_LINE_BYTES = 64 * 1024;
const MAX_ERROR_LEN = 240;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asBool(value: unknown): boolean {
  return value === true;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

export interface SurfaceGeometry {
  columns: number;
  rows?: number;
}

export function normalizePaneGeometry(raw: unknown): Map<string, SurfaceGeometry> {
  const out = new Map<string, SurfaceGeometry>();
  const root = asRecord(raw);
  const panes = Array.isArray(raw)
    ? raw
    : asArray(root?.panes ?? root?.result);

  for (const entry of panes) {
    const pane = asRecord(entry);
    if (!pane) continue;
    const columns = asPositiveInt(pane.columns ?? pane.cols ?? pane.width);
    if (!columns) continue;
    const rows = asPositiveInt(pane.rows ?? pane.height);
    const geom: SurfaceGeometry = rows ? { columns, rows } : { columns };

    const ids = new Set<string>();
    for (const sRef of asArray(pane.surface_refs)) {
      const s = asString(sRef);
      if (s) ids.add(s);
    }
    for (const sId of asArray(pane.surface_ids)) {
      const s = asString(sId);
      if (s) ids.add(s);
    }
    const selRef = asString(pane.selected_surface_ref);
    if (selRef) ids.add(selRef);
    const selId = asString(pane.selected_surface_id);
    if (selId) ids.add(selId);
    for (const surfEntry of asArray(pane.surfaces)) {
      const surf = asRecord(surfEntry);
      if (!surf) continue;
      const sRef = asString(surf.ref) ?? asString(surf.surface_ref);
      const sId = asString(surf.id) ?? asString(surf.surface_id) ?? asString(surf.uuid);
      if (sRef) ids.add(sRef);
      if (sId) ids.add(sId);
    }
    for (const id of ids) {
      out.set(id, geom);
    }
  }
  return out;
}

export function normalizeAgentState(raw: unknown): AgentActivityState {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (['needs_input', 'needs-input', 'waiting', 'permission', 'prompt', 'attention', 'needs approval'].includes(s)) {
    return 'needs_input';
  }
  if (['working', 'running', 'active', 'thinking', 'busy'].includes(s)) {
    return 'working';
  }
  if (['idle', 'ready', 'done', 'completed'].includes(s)) {
    return 'idle';
  }
  if (['ended', 'stopped', 'exited', 'hibernated'].includes(s)) {
    return 'ended';
  }
  return 'unknown';
}

export function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

export function computeStateRevision(
  health: HealthStatus,
  workspaces: WorkspaceSummary[],
  notifications: NotificationItem[],
  extra?: Record<string, unknown>
): string {
  // Exclude volatile wall-clock fields (e.g., observedAt) from semantic revision hashing
  const { observedAt: _observedAt, ...stableHealth } = health;
  const payload = extra
    ? { health: stableHealth, workspaces, notifications, ...extra }
    : { health: stableHealth, workspaces, notifications };
  return crypto
    .createHash('sha1')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 16);
}

export function sanitizeErrorMessage(raw: string, secrets: Array<string | undefined> = []): string {
  let msg = raw.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }
  if (msg.length > MAX_ERROR_LEN) {
    msg = `${msg.slice(0, MAX_ERROR_LEN - 3)}...`;
  }
  return msg || 'Unknown cmux error';
}

export function classifyCmuxError(
  errorMsg: string,
  meta?: { socketMode?: string; socketState?: string }
): { errorCode: HealthErrorCode; hint?: string } {
  const lower = errorMsg.toLowerCase();
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return {
      errorCode: 'timeout',
      hint: 'cmux CLI did not respond in time. Check whether cmux.app is hung or busy.',
    };
  }
  if (lower.includes('parse') || lower.includes('unexpected token') || lower.includes('invalid json')) {
    return {
      errorCode: 'parse_error',
      hint: 'cmux returned an unexpected response format. Check cmux version compatibility.',
    };
  }
  if (
    meta?.socketState === 'absent' ||
    /socket not found|no such file|enoent|connection refused/i.test(errorMsg)
  ) {
    return {
      errorCode: 'missing_socket',
      hint: 'Open cmux.app on your Mac so its control socket is active.',
    };
  }
  if (
    /invalid password|bad[_ ]password|unauthorized|auth_required|authentication (?:failed|required)|send auth|password required/i.test(
      errorMsg
    )
  ) {
    return {
      errorCode: 'bad_password',
      hint: 'Set CMUX_SOCKET_PASSWORD to match cmux Settings → Automation → Socket Control Mode.',
    };
  }
  if (meta?.socketMode === 'cmuxOnly' || /cmux[_ -]?only|not allowed|denied|permission/i.test(errorMsg)) {
    return {
      errorCode: 'cmux_only',
      hint:
        'cmux socket mode is "cmuxOnly". Switch Settings → Automation → Socket Control Mode to "password" and set CMUX_SOCKET_PASSWORD, or launch this bridge from inside a cmux terminal.',
    };
  }
  return { errorCode: 'unknown' };
}

export function normalizeNotifications(raw: unknown): NotificationItem[] {
  const obj = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : asArray(obj?.notifications ?? obj?.items ?? obj?.result);

  const items: NotificationItem[] = [];
  for (const entry of list) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const id =
      asString(rec.id) ??
      asString(rec.notification_id) ??
      asString(rec.uuid) ??
      hashText(JSON.stringify(rec));

    items.push({
      id,
      title: asString(rec.title) ?? 'Notification',
      subtitle: asString(rec.subtitle),
      body: asString(rec.body) ?? asString(rec.message),
      workspaceRef:
        asString(rec.workspace_ref) ??
        asString(rec.workspace_id) ??
        asString(rec.workspace),
      surfaceRef:
        asString(rec.surface_ref) ??
        asString(rec.surface_id) ??
        asString(rec.surface),
      isRead: rec.is_read === true || rec.read === true,
      timestamp:
        asString(rec.timestamp) ??
        asString(rec.created_at) ??
        (typeof rec.created_at === 'number'
          ? new Date(rec.created_at * (rec.created_at < 1e12 ? 1000 : 1)).toISOString()
          : undefined),
    });
  }
  return items;
}

export function normalizeSidebarState(raw: unknown): SidebarMetadata {
  const rec = asRecord(raw) ?? {};
  const result = asRecord(rec.result) ?? rec;

  const ports = asArray(result.ports ?? result.listening_ports)
    .map((p) => {
      if (typeof p === 'number') return p;
      const pRec = asRecord(p);
      if (pRec && typeof pRec.port === 'number') return pRec.port;
      const parsed = Number.parseInt(String(p), 10);
      return Number.isFinite(parsed) ? parsed : NaN;
    })
    .filter((n) => Number.isFinite(n));

  const statuses: StatusPill[] = asArray(result.status ?? result.statuses)
    .map((entry) => {
      const e = asRecord(entry);
      if (!e) return null;
      const key = asString(e.key) ?? 'status';
      const value = asString(e.value) ?? asString(e.text) ?? '';
      if (!value) return null;
      return {
        key,
        value,
        color: asString(e.color),
        icon: asString(e.icon),
      };
    })
    .filter((x): x is StatusPill => x !== null);

  const agents: AgentInfo[] = asArray(result.agents)
    .map((entry) => {
      const e = asRecord(entry);
      if (!e) return null;
      return {
        kind: asString(e.kind) ?? asString(e.agent) ?? asString(e.name) ?? 'agent',
        status: normalizeAgentState(e.status ?? e.state),
        lastActivityAt: asString(e.lastActivityAt) ?? asString(e.last_activity_at),
        surfaceRef: asString(e.surface_ref) ?? asString(e.surface_id),
      };
    })
    .filter((x): x is AgentInfo => x !== null);

  const logs: LogEntry[] = asArray(result.logs ?? result.log)
    .slice(-30)
    .map((entry) => {
      const e = asRecord(entry);
      if (!e) return null;
      const message = asString(e.message) ?? asString(e.text);
      if (!message) return null;
      return {
        level: asString(e.level) ?? 'info',
        source: asString(e.source),
        message,
        timestamp: asString(e.timestamp) ?? asString(e.created_at),
      };
    })
    .filter((x): x is LogEntry => x !== null);

  let progress: number | null = null;
  let progressLabel: string | undefined;
  if (typeof result.progress === 'number') {
    progress = result.progress;
  } else {
    const pObj = asRecord(result.progress);
    if (pObj && typeof pObj.value === 'number') {
      progress = pObj.value;
      progressLabel = asString(pObj.label);
    }
  }

  const gitBranches = asArray(result.git_branches);
  let fallbackBranch: string | undefined;
  for (const b of gitBranches) {
    if (typeof b === 'string' && b.trim()) {
      fallbackBranch = b.trim();
      break;
    }
    const bRec = asRecord(b);
    const bName = asString(bRec?.branch) ?? asString(bRec?.name);
    if (bName) {
      fallbackBranch = bName;
      break;
    }
  }
  const prUrls = asArray(result.pull_request_urls);
  const fallbackPr = prUrls.find((u): u is string => typeof u === 'string' && u.trim().length > 0);

  return {
    available: true,
    cwd:
      asString(result.focused_cwd) ??
      asString(result.cwd) ??
      asString(result.current_directory),
    gitBranch: asString(result.git_branch) ?? asString(result.branch) ?? fallbackBranch,
    gitDirty: typeof result.git_dirty === 'boolean' ? result.git_dirty : undefined,
    pr: asString(result.pr) ?? fallbackPr,
    prLabel: asString(result.pr_label),
    ports,
    progress,
    progressLabel: progressLabel ?? asString(result.progress_label),
    statuses,
    agents,
    logs,
  };
}

/**
 * Parses `cmux sidebar-state --workspace <ref>` multiline `key=value` text
 * emitted by cmux 0.65.2 (even when `--json` is passed).
 */
export function parseSidebarStateText(rawText: string): SidebarMetadata {
  const lines = rawText.split(/\r?\n/);
  let cwd: string | undefined;
  let focusedCwd: string | undefined;
  let gitBranch: string | undefined;
  let gitDirty: boolean | undefined;
  let pr: string | undefined;
  let prLabel: string | undefined;
  let ports: number[] = [];
  let progress: number | null = null;
  let progressLabel: string | undefined;
  const statuses: StatusPill[] = [];
  const agents: AgentInfo[] = [];
  const logs: LogEntry[] = [];

  let recognizedKeys = 0;
  let section: 'none' | 'status' | 'meta' | 'log' = 'none';

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const isIndented = rawLine.startsWith('  ') || rawLine.startsWith('\t');
    const trimmed = rawLine.trim();

    if (isIndented && section !== 'none') {
      if (section === 'status') {
        const eqIdx = trimmed.indexOf('=');
        const colonIdx = trimmed.indexOf(':');
        let key = 'status';
        let value = trimmed;
        if (eqIdx > 0 && (colonIdx === -1 || eqIdx < colonIdx)) {
          key = trimmed.slice(0, eqIdx).trim();
          value = trimmed.slice(eqIdx + 1).trim();
        } else if (colonIdx > 0) {
          key = trimmed.slice(0, colonIdx).trim();
          value = trimmed.slice(colonIdx + 1).trim();
        }
        // Strip optional trailing metadata parens `(icon=..., color=...)` or bare `icon=... color=...`
        const cleanVal = value
          .replace(/\s+\((?:icon|color)=[^)]*\)\s*$/i, '')
          .replace(/(?:\s+(?:icon|color)=\S+)+\s*$/i, '')
          .trim();
        if (cleanVal) {
          statuses.push({ key, value: cleanVal });
          const st = normalizeAgentState(cleanVal);
          if (st !== 'unknown' && /agent|claude|codex|opencode|gemini|aider|status/i.test(key)) {
            agents.push({ kind: key, status: st });
          }
        }
      } else if (section === 'log') {
        const match = /^\[([^\]]+)\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/.exec(trimmed);
        if (match) {
          logs.push({
            level: match[1].toLowerCase(),
            source: match[2] || undefined,
            message: match[3] || trimmed,
          });
        } else {
          logs.push({ level: 'info', message: trimmed });
        }
      }
      continue;
    }

    section = 'none';
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();

    switch (key) {
      case 'tab':
      case 'color':
      case 'focused_panel':
        recognizedKeys++;
        break;
      case 'cwd':
        recognizedKeys++;
        if (val && val !== 'none' && val !== 'unknown') cwd = val;
        break;
      case 'focused_cwd':
        recognizedKeys++;
        if (val && val !== 'none' && val !== 'unknown') focusedCwd = val;
        break;
      case 'git_branch':
        recognizedKeys++;
        if (val && val !== 'none') {
          const match = /^(.+?)\s+(dirty|clean)$/i.exec(val);
          if (match) {
            gitBranch = match[1].trim();
            gitDirty = match[2].toLowerCase() === 'dirty';
          } else {
            gitBranch = val;
          }
        }
        break;
      case 'pr':
        recognizedKeys++;
        if (val && val !== 'none') pr = val;
        break;
      case 'pr_label':
        recognizedKeys++;
        if (val && val !== 'none') prLabel = val;
        break;
      case 'ports':
        recognizedKeys++;
        if (val && val !== 'none') {
          ports = val
            .split(',')
            .map((p) => Number.parseInt(p.trim(), 10))
            .filter((n) => Number.isFinite(n) && n > 0);
        }
        break;
      case 'progress':
        recognizedKeys++;
        if (val && val !== 'none') {
          const parts = val.split(/\s+/);
          const num = Number.parseFloat(parts[0]);
          if (Number.isFinite(num)) {
            progress = Math.max(0, Math.min(1, num));
            progressLabel = parts.slice(1).join(' ').trim() || undefined;
          }
        }
        break;
      case 'status_count':
        recognizedKeys++;
        section = 'status';
        break;
      case 'meta_block_count':
        recognizedKeys++;
        section = 'meta';
        break;
      case 'log_count':
        recognizedKeys++;
        section = 'log';
        break;
      default:
        break;
    }
  }

  return {
    available: recognizedKeys > 0,
    cwd: focusedCwd ?? cwd,
    gitBranch,
    gitDirty,
    pr,
    prLabel,
    ports,
    progress,
    progressLabel,
    statuses,
    agents,
    logs: logs.slice(-30),
  };
}

export function parseSidebarState(rawText: string): SidebarMetadata {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      available: false,
      ports: [],
      progress: null,
      statuses: [],
      agents: [],
      logs: [],
    };
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return normalizeSidebarState(JSON.parse(trimmed));
    } catch {
      // Fall through to text parser
    }
  }
  return parseSidebarStateText(trimmed);
}

export function deriveWorkspaceStatus(
  sidebar: SidebarMetadata,
  unreadCount: number
): AgentActivityState {
  if (sidebar.agents.some((a) => a.status === 'needs_input')) return 'needs_input';
  if (unreadCount > 0) return 'needs_input';
  if (sidebar.agents.some((a) => a.status === 'working')) return 'working';
  for (const pill of sidebar.statuses) {
    const st = normalizeAgentState(pill.value);
    if (st === 'needs_input' || st === 'working') return st;
  }
  if (!sidebar.available) return 'unknown';
  if (sidebar.agents.some((a) => a.status === 'idle')) return 'idle';
  if (sidebar.agents.length > 0 && sidebar.agents.every((a) => a.status === 'ended')) {
    return 'ended';
  }
  return 'idle';
}

function normalizeSurfaceType(raw: unknown): SurfaceSummary['type'] {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s.includes('browser') || s.includes('web')) return 'browser';
  if (s.includes('sim') || s.includes('ios')) return 'simulator';
  if (s.includes('agent')) return 'agent-session';
  if (s.includes('term') || s === '' || s === 'shell') return 'terminal';
  return 'other';
}

export function normalizeTree(
  rawTree: unknown,
  notifications: NotificationItem[],
  sidebarsByWorkspace: Map<string, SidebarMetadata>
): WorkspaceSummary[] {
  const root = asRecord(rawTree) ?? {};
  const windows = asArray(root.windows ?? root.result ?? (Array.isArray(rawTree) ? rawTree : []));
  const workspaces: WorkspaceSummary[] = [];

  // Index unread notifications once (O(notifications)) instead of scanning per workspace
  const unreadByWorkspace = new Map<string, number>();
  for (const n of notifications) {
    if (!n.isRead && n.workspaceRef) {
      unreadByWorkspace.set(n.workspaceRef, (unreadByWorkspace.get(n.workspaceRef) ?? 0) + 1);
    }
  }

  for (const winEntry of windows) {
    const win = asRecord(winEntry);
    if (!win) continue;
    const windowRef = asString(win.ref) ?? asString(win.id) ?? 'window:1';
    const wsList = asArray(win.workspaces);

    for (const wsEntry of wsList) {
      const ws = asRecord(wsEntry);
      if (!ws) continue;
      const wsRef = asString(ws.ref) ?? asString(ws.id) ?? asString(ws.workspace_id) ?? 'workspace:1';
      const wsUuid = asString(ws.uuid) ?? (wsRef !== asString(ws.id) ? asString(ws.id) : undefined);

      const surfaces: SurfaceSummary[] = [];
      for (const paneEntry of asArray(ws.panes)) {
        const pane = asRecord(paneEntry);
        if (!pane) continue;
        const paneRef = asString(pane.ref) ?? asString(pane.id) ?? 'pane:1';
        const paneFocused = asBool(pane.focused) || asBool(pane.active);

        for (const surfEntry of asArray(pane.surfaces)) {
          const surf = asRecord(surfEntry);
          if (!surf) continue;
          const surfRef = asString(surf.ref) ?? asString(surf.id) ?? asString(surf.surface_id);
          if (!surfRef) continue;
          const surfCols = asPositiveInt(surf.columns ?? surf.cols ?? pane.columns ?? pane.cols);
          const surfRows = asPositiveInt(surf.rows ?? pane.rows);
          surfaces.push({
            ref: surfRef,
            uuid: asString(surf.uuid) ?? (surfRef !== asString(surf.id) ? asString(surf.id) : undefined),
            title:
              asString(surf.title) ??
              asString(surf.name) ??
              asString(surf.command) ??
              surfRef,
            type: normalizeSurfaceType(surf.type ?? surf.kind),
            url: asString(surf.url),
            ...(surfCols ? { columns: surfCols } : {}),
            ...(surfRows ? { rows: surfRows } : {}),
            selected: asBool(surf.selected),
            focused: asBool(surf.focused) || asBool(surf.active) || (paneFocused && asBool(surf.selected)),
            paneRef,
            workspaceRef: wsRef,
            windowRef,
          });
        }
      }

      const fallbackCwd = asString(ws.cwd);
      const fallbackBranch = asString(ws.git_branch);
      const sidebar =
        sidebarsByWorkspace.get(wsRef) ??
        (wsUuid ? sidebarsByWorkspace.get(wsUuid) : undefined) ?? {
          available: false,
          cwd: fallbackCwd,
          gitBranch: fallbackBranch,
          ports: [],
          progress: null,
          statuses: [],
          agents: [],
          logs: [],
        };

      const unreadCount =
        (unreadByWorkspace.get(wsRef) ?? 0) +
        (wsUuid && wsUuid !== wsRef ? unreadByWorkspace.get(wsUuid) ?? 0 : 0);

      workspaces.push({
        ref: wsRef,
        uuid: wsUuid,
        windowRef,
        title: asString(ws.title) ?? asString(ws.name) ?? wsRef,
        selected: asBool(ws.selected),
        active: asBool(ws.active) || asBool(ws.focused),
        unreadCount,
        status: deriveWorkspaceStatus(sidebar, unreadCount),
        sidebar,
        surfaces,
      });
    }
  }

  return workspaces;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

interface CliExecOptions {
  stdin?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  allowTruncate?: boolean;
  isMutation?: boolean;
  priority?: LimiterPriority;
  queueTimeoutMs?: number;
}

interface CliExecResult {
  stdout: string;
  truncated: boolean;
}

interface CachedSidebarEntry {
  sidebar: SidebarMetadata;
  fetchedAt: number;
}

export class RealCmuxClient implements CmuxClient {
  private readonly config: AppConfig;
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly surfaceQueues = new Map<string, Promise<void>>();
  private readonly socketClient: CmuxSocketClient;
  private socketBackoffUntil = 0;

  // Canonical ID lookup maps (populated from tree snapshots)
  private readonly workspaceUuidByRef = new Map<string, string>();
  private readonly workspaceRefByUuid = new Map<string, string>();
  private readonly surfaceUuidByRef = new Map<string, string>();
  private readonly surfaceRefByUuid = new Map<string, string>();
  private readonly surfaceWorkspaceByRef = new Map<string, string>();

  // Scoped event-driven pane geometry cache (populated via pane.list / list-panes)
  private readonly surfaceGeometryCache = new Map<string, SurfaceGeometry & { fetchedAt: number }>();
  private readonly workspaceGeometryFetched = new Map<
    string,
    { fetchedAt: number; fetchedGen: number; unsupported?: boolean; retryAfter?: number }
  >();
  private readonly workspaceGeometryDirtyGen = new Map<string, number>();
  private readonly workspaceGeometryInFlight = new Map<string, Promise<void>>();
  private geometryEventSeq = 1;
  private allGeometryGen = 1;

  // Scoped event-driven caches (generation-tracked so in-flight fetches never erase newer invalidations)
  private lastNotifications: NotificationItem[] = [];
  private notificationsGen = 1;
  private notificationsFetchedGen = 0;
  private lastNotificationsAt = 0;
  private readonly sidebarCache = new Map<string, CachedSidebarEntry & { fetchedGen: number }>();
  private readonly sidebarDirtyGen = new Map<string, number>();
  private readonly sidebarHydrationInFlight = new Set<string>();
  private sidebarEventSeq = 1;
  private allSidebarsGen = 1;
  private lastEventBootId?: string;
  private lastEventSeq?: number;
  private eventStreamActive = false;

  private lastHealthCache: { status: HealthStatus; observedAtMs: number } | null = null;
  private cachedMeta: {
    fetchedAt: number;
    version?: string;
    socketMode?: string;
    socketPath?: string;
    socketState?: string;
  } | null = null;

  private metrics = {
    cliSpawns: 0,
    sidebarFetches: 0,
    sidebarCacheHits: 0,
    healthCacheHits: 0,
    bulkSidebarSnapshots: 0,
  };

  constructor(config: AppConfig) {
    this.config = config;
    this.socketClient = new CmuxSocketClient({
      socketPath: config.cmuxSocketPath || process.env.CMUX_SOCKET_PATH || undefined,
      password: config.cmuxSocketPassword || undefined,
      sanitize: (msg) => this.sanitize(msg),
    });
  }

  getMetrics(): Record<string, number> {
    return {
      ...this.metrics,
      ...this.socketClient.getMetrics(),
    };
  }

  private resolveWorkspaceId(workspace: string | undefined): string | undefined {
    if (!workspace) return undefined;
    return this.workspaceUuidByRef.get(workspace) ?? workspace;
  }

  private resolveSurfaceId(surface: string): string {
    return this.surfaceUuidByRef.get(surface) ?? surface;
  }

  private canonicalSurfaceQueueKey(surface: string): string {
    return this.surfaceUuidByRef.get(surface) ?? surface;
  }

  private updateIdMaps(workspaces: WorkspaceSummary[]): void {
    this.workspaceUuidByRef.clear();
    this.workspaceRefByUuid.clear();
    this.surfaceUuidByRef.clear();
    this.surfaceRefByUuid.clear();
    this.surfaceWorkspaceByRef.clear();
    for (const ws of workspaces) {
      if (ws.uuid) {
        this.workspaceUuidByRef.set(ws.ref, ws.uuid);
        this.workspaceRefByUuid.set(ws.uuid, ws.ref);
      }
      for (const s of ws.surfaces) {
        this.surfaceWorkspaceByRef.set(s.ref, ws.ref);
        if (s.uuid) {
          this.surfaceUuidByRef.set(s.ref, s.uuid);
          this.surfaceRefByUuid.set(s.uuid, s.ref);
          this.surfaceWorkspaceByRef.set(s.uuid, ws.ref);
        }
        const cachedGeom =
          this.surfaceGeometryCache.get(s.ref) ??
          (s.uuid ? this.surfaceGeometryCache.get(s.uuid) : undefined);
        if (cachedGeom) {
          if (!s.columns) s.columns = cachedGeom.columns;
          if (!s.rows && cachedGeom.rows) s.rows = cachedGeom.rows;
        }
      }
    }
  }

  private markAllGeometryDirty(): void {
    this.geometryEventSeq += 1;
    this.allGeometryGen = this.geometryEventSeq;
  }

  private markWorkspaceGeometryDirty(wsRef: string): void {
    this.geometryEventSeq += 1;
    this.workspaceGeometryDirtyGen.set(wsRef, this.geometryEventSeq);
  }

  private markNotificationsDirty(): void {
    this.notificationsGen += 1;
  }

  private markAllSidebarsDirty(): void {
    this.sidebarEventSeq += 1;
    this.allSidebarsGen = this.sidebarEventSeq;
  }

  private markWorkspaceSidebarDirty(wsRef: string): void {
    this.sidebarEventSeq += 1;
    this.sidebarDirtyGen.set(wsRef, this.sidebarEventSeq);
  }

  private noteEventForCache(frame: CmuxEventFrame): void {
    if (frame.bootId && this.lastEventBootId && frame.bootId !== this.lastEventBootId) {
      // cmux restarted: invalidate all cached sidebars, notifications & geometry
      this.markAllSidebarsDirty();
      this.markNotificationsDirty();
      this.markAllGeometryDirty();
      this.sidebarCache.clear();
      this.surfaceGeometryCache.clear();
    }
    if (frame.bootId) this.lastEventBootId = frame.bootId;
    if (typeof frame.seq === 'number') this.lastEventSeq = frame.seq;

    if (frame.gap) {
      this.markAllSidebarsDirty();
      this.markNotificationsDirty();
      this.markAllGeometryDirty();
      return;
    }
    if (frame.isAck || frame.isHeartbeat) return;

    const nameLower = frame.name.toLowerCase();
    const catLower = (frame.category ?? '').toLowerCase();
    const wsRef =
      frame.workspaceRef ??
      (frame.workspaceUuid ? this.workspaceRefByUuid.get(frame.workspaceUuid) : undefined) ??
      (frame.surfaceRef ? this.surfaceWorkspaceByRef.get(frame.surfaceRef) : undefined);

    if (
      nameLower.includes('resize') ||
      nameLower.includes('pane') ||
      nameLower.includes('split') ||
      nameLower.includes('layout') ||
      nameLower.includes('window') ||
      nameLower.includes('geometry') ||
      nameLower.includes('surface') ||
      catLower.includes('pane') ||
      catLower.includes('layout') ||
      catLower.includes('window')
    ) {
      if (wsRef) {
        this.markWorkspaceGeometryDirty(wsRef);
      } else {
        this.markAllGeometryDirty();
      }
    }

    if (catLower.includes('notif') || nameLower.includes('notif')) {
      this.markNotificationsDirty();
    }

    if (wsRef) {
      this.markWorkspaceSidebarDirty(wsRef);
    } else if (
      nameLower.includes('sidebar') ||
      nameLower.includes('status') ||
      nameLower.includes('workspace') ||
      nameLower.includes('agent') ||
      nameLower.includes('git') ||
      nameLower.includes('progress')
    ) {
      this.markAllSidebarsDirty();
    }
  }

  private canUseSocket(): boolean {
    return Boolean(this.socketClient.getSocketPath()) && Date.now() >= this.socketBackoffUntil;
  }

  private async trySocketRead<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    priority: LimiterPriority = 'interactive'
  ): Promise<{ ok: true; result: T } | { ok: false; unsupported?: boolean }> {
    if (!this.canUseSocket()) return { ok: false };
    try {
      const result = await this.socketClient.callRead<T>(method, params, timeoutMs, priority);
      return { ok: true, result };
    } catch (err) {
      // SECURITY: Never fall back or bypass auth/policy denials or non-transport RPC errors!
      if (err instanceof CmuxSocketAuthError) {
        throw err;
      }
      if (err instanceof CmuxSocketUnsupportedError) {
        return { ok: false, unsupported: true };
      }
      if (err instanceof CmuxSocketTransportError) {
        this.socketBackoffUntil = Date.now() + SOCKET_RETRY_BACKOFF_MS;
        return { ok: false };
      }
      throw err;
    }
  }

  private buildGlobalArgs(): string[] {
    const args: string[] = [];
    if (this.config.cmuxSocketPath) {
      args.push('--socket', this.config.cmuxSocketPath);
    }
    // SECURITY: Never pass cmuxSocketPassword via CLI argv (visible to ps/eproc).
    // It is passed strictly via CMUX_SOCKET_PASSWORD in the scrubbed child env.
    return args;
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
      HOME: process.env.HOME || '',
      USER: process.env.USER || '',
      TMPDIR: process.env.TMPDIR || '/tmp',
      LANG: process.env.LANG || 'en_US.UTF-8',
      LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
    };
    // Preserve caller cmux terminal context if present so cmuxOnly mode works when launched inside cmux
    if (process.env.CMUX_SURFACE_ID) env.CMUX_SURFACE_ID = process.env.CMUX_SURFACE_ID;
    if (process.env.CMUX_WORKSPACE_ID) env.CMUX_WORKSPACE_ID = process.env.CMUX_WORKSPACE_ID;
    if (process.env.CMUX_SOCKET_PATH) env.CMUX_SOCKET_PATH = process.env.CMUX_SOCKET_PATH;

    if (this.config.cmuxSocketPath) {
      env.CMUX_SOCKET_PATH = this.config.cmuxSocketPath;
    }
    if (this.config.cmuxSocketPassword) {
      env.CMUX_SOCKET_PASSWORD = this.config.cmuxSocketPassword;
    }
    return env;
  }

  private sanitize(msg: string): string {
    return sanitizeErrorMessage(msg, [this.config.cmuxSocketPassword, this.config.bridgeToken]);
  }

  private runCliDetailed(args: string[], options?: CliExecOptions): Promise<CliExecResult> {
    const fullArgs = [...this.buildGlobalArgs(), ...args];
    const timeoutMs = options?.timeoutMs ?? 8000;
    const maxStdoutBytes = options?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
    const allowTruncate = options?.allowTruncate === true;
    const isMutation = options?.isMutation === true;
    const priority: LimiterPriority = options?.priority ?? (isMutation ? 'interactive' : 'background');
    const queueTimeoutMs = options?.queueTimeoutMs ?? (isMutation ? timeoutMs : Math.min(timeoutMs, 6000));

    return sharedProcessLimiter.run(
      () =>
        new Promise((resolve, reject) => {
          this.metrics.cliSpawns += 1;
          const child = spawn(this.config.cmuxBin, fullArgs, {
            env: this.buildEnv(),
            stdio: [options?.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          });
      this.activeChildren.add(child);

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let truncated = false;
      let timedOut = false;
      let overflowed = false;
      let settled = false;
      let killEscalation: NodeJS.Timeout | null = null;

      const terminateChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        if (!killEscalation) {
          killEscalation = setTimeout(() => {
            if (child.exitCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
            }
          }, 1500);
          killEscalation.unref();
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        if (killEscalation) clearTimeout(killEscalation);
        this.activeChildren.delete(child);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (truncated || overflowed) return;
        if (outBytes + chunk.length > maxStdoutBytes) {
          const remaining = maxStdoutBytes - outBytes;
          if (remaining > 0) {
            outChunks.push(chunk.subarray(0, remaining));
            outBytes += remaining;
          }
          if (allowTruncate) {
            truncated = true;
          } else {
            overflowed = true;
          }
          terminateChild();
          return;
        }
        outChunks.push(chunk);
        outBytes += chunk.length;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (errBytes < MAX_STDERR_BYTES) {
          const take = Math.min(chunk.length, MAX_STDERR_BYTES - errBytes);
          errChunks.push(chunk.subarray(0, take));
          errBytes += take;
        }
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const detail = this.sanitize(err.message);
        reject(new Error(`cmux ${args[0] ?? ''} failed to start: ${detail}`));
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();

        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8');

        if (timedOut) {
          const msg = `cmux ${args[0] ?? ''} timed out after ${timeoutMs}ms`;
          reject(isMutation ? new AmbiguousMutationError(msg) : new Error(msg));
          return;
        }
        if (overflowed) {
          reject(new Error(`cmux ${args[0] ?? ''} output exceeded ${maxStdoutBytes} bytes`));
          return;
        }
        if (truncated && allowTruncate) {
          resolve({ stdout, truncated: true });
          return;
        }
        if (code === 0) {
          resolve({ stdout, truncated: false });
          return;
        }
        if (isMutation && code === null && signal) {
          reject(new AmbiguousMutationError(`cmux ${args[0] ?? ''} interrupted by ${signal}`));
          return;
        }
        const detail = this.sanitize(stderr || `cmux ${args[0] ?? ''} exited with code ${code ?? signal ?? 'unknown'}`);
        reject(new Error(detail));
      });

      if (options?.stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when child exits early; close handler reports the exit status
        });
        child.stdin.end(options.stdin, 'utf8');
      }
    }),
      { priority, queueTimeoutMs }
    );
  }

  private async runCli(args: string[], options?: CliExecOptions): Promise<string> {
    const res = await this.runCliDetailed(args, options);
    return res.stdout;
  }

  private async runJson(args: string[], timeoutMs = 8000): Promise<unknown> {
    const out = await this.runCli(['--json', ...args], { timeoutMs });
    const trimmed = out.trim();
    if (!trimmed) return {};
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON from cmux ${args[0] ?? ''}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async getMeta(force = false): Promise<{
    version?: string;
    socketMode?: string;
    socketPath?: string;
    socketState?: string;
  }> {
    if (!force && this.cachedMeta && Date.now() - this.cachedMeta.fetchedAt < META_CACHE_TTL_MS) {
      return this.cachedMeta;
    }

    let version: string | undefined = this.cachedMeta?.version;
    let socketMode: string | undefined;
    let socketPath: string | undefined;
    let socketState: string | undefined;

    if (!version || force) {
      try {
        version = (await this.runCli(['version'], { timeoutMs: 3000 })).trim();
      } catch {
        // ignore
      }
    }

    try {
      const statusRaw = await this.runCli(['socket-status', '--json'], { timeoutMs: 3000 });
      const parsed = asRecord(JSON.parse(statusRaw));
      socketMode = asString(parsed?.effective_mode) ?? asString(parsed?.configured_mode);
      socketPath = asString(parsed?.socket_path);
      socketState = asString(parsed?.socket_path_state);
    } catch {
      // ignore
    }

    this.cachedMeta = {
      fetchedAt: Date.now(),
      version,
      socketMode,
      socketPath,
      socketState,
    };
    if (socketPath && !this.config.cmuxSocketPath) {
      this.socketClient.setSocketPath(socketPath);
    }
    return this.cachedMeta;
  }

  private enqueueSurfaceMutation<T>(surface: string, fn: () => Promise<T>): Promise<T> {
    const queueKey = this.canonicalSurfaceQueueKey(surface);
    const prev = this.surfaceQueues.get(queueKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.surfaceQueues.set(queueKey, tail);
    void tail.finally(() => {
      if (this.surfaceQueues.get(queueKey) === tail) {
        this.surfaceQueues.delete(queueKey);
      }
    });
    return next;
  }

  private getKnownMeta(): {
    version?: string;
    socketMode?: string;
    socketPath?: string;
    socketState?: string;
  } {
    return {
      version: this.cachedMeta?.version,
      socketMode: this.cachedMeta?.socketMode,
      socketPath: this.socketClient.getSocketPath() ?? this.cachedMeta?.socketPath,
      socketState: this.cachedMeta?.socketState,
    };
  }

  async getHealth(options?: { force?: boolean; cached?: boolean }): Promise<HealthStatus> {
    const force = options?.force === true;
    const allowCached = !force && options?.cached !== false;
    if (
      allowCached &&
      this.lastHealthCache &&
      Date.now() - this.lastHealthCache.observedAtMs < HEALTH_CACHE_TTL_MS
    ) {
      this.metrics.healthCacheHits += 1;
      return { ...this.lastHealthCache.status };
    }
    if (force) {
      this.socketBackoffUntil = 0;
    }
    // Avoid spawning CLI meta probes when we already have a configured/discovered socket path
    let meta = this.socketClient.getSocketPath()
      ? this.getKnownMeta()
      : await this.getMeta(force);
    let refreshedMeta = !this.socketClient.getSocketPath();
    try {
      const sockRes = await this.trySocketRead('system.ping', {}, 2500);
      let transport: 'socket' | 'cli' = 'cli';
      let pingVersion: string | undefined;
      if (sockRes.ok) {
        transport = 'socket';
        const pingRec = asRecord(sockRes.result);
        pingVersion = asString(pingRec?.version);
        if (pingVersion) {
          this.cachedMeta = {
            fetchedAt: Date.now(),
            version: pingVersion,
            socketMode: meta.socketMode,
            socketPath: meta.socketPath,
            socketState: meta.socketState ?? 'listening',
          };
        }
      } else {
        if (!refreshedMeta) {
          meta = await this.getMeta(force);
          refreshedMeta = true;
        }
        await this.runCli(['ping'], { timeoutMs: 3000, priority: 'interactive' });
      }
      const status: HealthStatus = {
        ok: true,
        mockMode: false,
        cmuxReachable: true,
        socketMode: meta.socketMode,
        socketPath: meta.socketPath,
        socketState: meta.socketState ?? (transport === 'socket' ? 'listening' : undefined),
        transport,
        version: pingVersion ?? meta.version,
        observedAt: new Date().toISOString(),
      };
      this.lastHealthCache = { status, observedAtMs: Date.now() };
      return status;
    } catch (err) {
      const freshMeta =
        err instanceof CmuxSocketAuthError || refreshedMeta
          ? meta
          : await this.getMeta(true);
      const error = this.sanitize(err instanceof Error ? err.message : String(err));
      const { errorCode, hint } = classifyCmuxError(error, freshMeta);
      const status: HealthStatus = {
        ok: false,
        mockMode: false,
        cmuxReachable: false,
        socketMode: freshMeta.socketMode,
        socketPath: freshMeta.socketPath,
        socketState: freshMeta.socketState,
        version: freshMeta.version,
        observedAt: new Date().toISOString(),
        errorCode,
        hint,
        error,
      };
      this.lastHealthCache = { status, observedAtMs: Date.now() };
      return status;
    }
  }

  private async fetchTreeRaw(): Promise<{ raw: unknown; viaSocket: boolean }> {
    // cmux 0.65.2 system.tree reads `all_windows` (default false)
    const sock = await this.trySocketRead('system.tree', { all_windows: true }, 5000, 'interactive');
    if (sock.ok) return { raw: sock.result, viaSocket: true };
    const raw = await this.runJson(['tree', '--all'], 6000);
    return { raw, viaSocket: false };
  }

  private async fetchNotificationsRaw(): Promise<{ ok: true; raw: unknown } | { ok: false; raw: null }> {
    try {
      const sock = await this.trySocketRead('notification.list', {}, 5000, 'background');
      if (sock.ok) return { ok: true, raw: sock.result };
    } catch (err) {
      if (err instanceof CmuxSocketAuthError) throw err;
    }
    return this.runJson(['list-notifications'], 6000)
      .then((raw) => ({ ok: true as const, raw }))
      .catch(() => ({ ok: false as const, raw: null }));
  }

  private async fetchBulkSidebarsIfSupported(): Promise<
    Map<string, { sidebar: SidebarMetadata; rich: boolean }> | null
  > {
    if (!this.canUseSocket()) return null;
    try {
      const sock = await this.trySocketRead('extension.sidebar.snapshot', {}, 4000, 'background');
      if (!sock.ok) return null;
      const root = asRecord(sock.result);
      const entries = asArray(
        root?.workspaces ?? root?.sidebars ?? (Array.isArray(sock.result) ? sock.result : [])
      );
      if (entries.length === 0) return null;
      const result = new Map<string, { sidebar: SidebarMetadata; rich: boolean }>();
      for (const entry of entries) {
        const rec = asRecord(entry);
        if (!rec) continue;
        const ref =
          asString(rec.workspace_ref) ??
          asString(rec.ref) ??
          asString(rec.workspace_id) ??
          asString(rec.id);
        if (!ref) continue;
        const rawSidebar = asRecord(rec.sidebar) ?? rec;
        const parsed = normalizeSidebarState(rawSidebar);
        // cmux 0.65.2 extension.sidebar.snapshot exposes cwd/branches/ports/PRs; check whether
        // custom status/agent/progress/log fields were also included before skipping CLI enrichment.
        const rich =
          'statuses' in rawSidebar ||
          'status' in rawSidebar ||
          'agents' in rawSidebar ||
          'progress' in rawSidebar ||
          'logs' in rawSidebar ||
          'log' in rawSidebar;
        if (parsed.available) {
          result.set(ref, { sidebar: parsed, rich });
        }
      }
      if (result.size > 0) {
        this.metrics.bulkSidebarSnapshots += 1;
        return result;
      }
      return null;
    } catch (err) {
      if (err instanceof CmuxSocketAuthError) throw err;
      return null;
    }
  }

  async getState(options?: {
    force?: boolean;
    awaitSidebars?: boolean;
    onSidebarsHydrated?: () => void;
  }): Promise<StateSnapshot> {
    const force = options?.force === true;
    const awaitSidebars = options?.awaitSidebars !== false;
    const meta = this.socketClient.getSocketPath()
      ? this.getKnownMeta()
      : await this.getMeta(false);
    let treeRaw: unknown;
    let viaSocket = false;
    let notifications: NotificationItem[] = this.lastNotifications;
    let notificationsStale = false;
    const now = Date.now();
    const notifGenAtStart = this.notificationsGen;
    const notificationsDirty = this.notificationsFetchedGen < notifGenAtStart;
    const shouldFetchNotifications =
      force ||
      !this.eventStreamActive ||
      notificationsDirty ||
      now - this.lastNotificationsAt >= SIDEBAR_CACHE_TTL_MS;

    try {
      const [treeRes, notifRes] = await Promise.all([
        this.fetchTreeRaw(),
        shouldFetchNotifications
          ? this.fetchNotificationsRaw()
          : Promise.resolve({ ok: true as const, raw: null as unknown, cached: true as const }),
      ]);
      treeRaw = treeRes.raw;
      viaSocket = treeRes.viaSocket;
      if ('cached' in notifRes && notifRes.cached) {
        notifications = this.lastNotifications;
      } else if (notifRes.ok) {
        notifications = normalizeNotifications(notifRes.raw);
        this.lastNotifications = notifications;
        this.lastNotificationsAt = Date.now();
        // Only mark notifications clean up to the generation observed before the fetch started
        this.notificationsFetchedGen = Math.max(this.notificationsFetchedGen, notifGenAtStart);
      } else {
        notificationsStale = true;
      }
    } catch (err) {
      const freshMeta =
        err instanceof CmuxSocketAuthError ? meta : await this.getMeta(true);
      const error = this.sanitize(err instanceof Error ? err.message : String(err));
      const { errorCode, hint } = classifyCmuxError(error, freshMeta);
      const health: HealthStatus = {
        ok: false,
        mockMode: false,
        cmuxReachable: false,
        socketMode: freshMeta.socketMode,
        socketPath: freshMeta.socketPath,
        socketState: freshMeta.socketState,
        version: freshMeta.version,
        observedAt: new Date().toISOString(),
        errorCode,
        hint,
        error,
      };
      this.lastHealthCache = { status: health, observedAtMs: Date.now() };
      return {
        revision: computeStateRevision(health, [], [], { stale: false }),
        timestamp: new Date().toISOString(),
        health,
        workspaces: [],
        notifications: [],
      };
    }

    const health: HealthStatus = {
      ok: true,
      mockMode: false,
      cmuxReachable: true,
      socketMode: meta.socketMode,
      socketPath: meta.socketPath,
      socketState: meta.socketState,
      transport: viaSocket ? 'socket' : 'cli',
      version: meta.version,
      observedAt: new Date().toISOString(),
    };
    this.lastHealthCache = { status: health, observedAtMs: Date.now() };

    const workspaces = normalizeTree(treeRaw, notifications, new Map());
    this.updateIdMaps(workspaces);

    // Prune deleted workspaces from sidebar cache and dirty-generation map
    const liveRefs = new Set(workspaces.map((w) => w.ref));
    for (const cachedRef of this.sidebarCache.keys()) {
      if (!liveRefs.has(cachedRef)) {
        this.sidebarCache.delete(cachedRef);
      }
    }
    for (const dirtyRef of this.sidebarDirtyGen.keys()) {
      if (!liveRefs.has(dirtyRef)) {
        this.sidebarDirtyGen.delete(dirtyRef);
      }
    }
    for (const wsKey of this.workspaceGeometryFetched.keys()) {
      if (wsKey !== '_default' && !liveRefs.has(wsKey)) {
        this.workspaceGeometryFetched.delete(wsKey);
      }
    }
    for (const wsKey of this.workspaceGeometryDirtyGen.keys()) {
      if (!liveRefs.has(wsKey)) {
        this.workspaceGeometryDirtyGen.delete(wsKey);
      }
    }

    const workspacesNeedingSidebar: Array<{ ws: WorkspaceSummary; requiredGen: number }> = [];
    for (const ws of workspaces) {
      const requiredGen = Math.max(this.allSidebarsGen, this.sidebarDirtyGen.get(ws.ref) ?? 0);
      const cached = this.sidebarCache.get(ws.ref);
      const isFresh =
        !force &&
        this.eventStreamActive &&
        cached !== undefined &&
        cached.fetchedGen >= requiredGen &&
        now - cached.fetchedAt < SIDEBAR_CACHE_TTL_MS;
      if (isFresh && cached) {
        this.metrics.sidebarCacheHits += 1;
        ws.sidebar = cached.sidebar;
        ws.status = deriveWorkspaceStatus(ws.sidebar, ws.unreadCount);
      } else {
        workspacesNeedingSidebar.push({ ws, requiredGen });
      }
    }

    if (workspacesNeedingSidebar.length > 0) {
      const bulkSidebars = await this.fetchBulkSidebarsIfSupported();

      const remainingForCli: Array<{
        ws: WorkspaceSummary;
        requiredGen: number;
        bulkPartial?: SidebarMetadata;
      }> = [];
      for (const item of workspacesNeedingSidebar) {
        const { ws, requiredGen } = item;
        const bulkEntry =
          bulkSidebars?.get(ws.ref) ?? (ws.uuid ? bulkSidebars?.get(ws.uuid) : undefined);
        if (bulkEntry?.rich) {
          this.sidebarCache.set(ws.ref, {
            sidebar: bulkEntry.sidebar,
            fetchedAt: Date.now(),
            fetchedGen: requiredGen,
          });
          ws.sidebar = bulkEntry.sidebar;
          ws.status = deriveWorkspaceStatus(ws.sidebar, ws.unreadCount);
        } else {
          remainingForCli.push({ ws, requiredGen, bulkPartial: bulkEntry?.sidebar });
        }
      }

      if (remainingForCli.length > 0) {
        const hydrateOne = async ({
          ws,
          requiredGen,
          bulkPartial,
        }: {
          ws: WorkspaceSummary;
          requiredGen: number;
          bulkPartial?: SidebarMetadata;
        }): Promise<boolean> => {
          this.metrics.sidebarFetches += 1;
          try {
            // Prefer canonical UUID when known so cmux skips workspace.list ref resolution
            const targetWs = ws.uuid ?? ws.ref;
            const rawText = await this.runCli(['sidebar-state', '--workspace', targetWs], {
              timeoutMs: 4000,
              priority: 'background',
            });
            const parsed = parseSidebarState(rawText);
            const merged: SidebarMetadata = bulkPartial
              ? {
                  ...parsed,
                  cwd: parsed.cwd ?? bulkPartial.cwd,
                  gitBranch: parsed.gitBranch ?? bulkPartial.gitBranch,
                  pr: parsed.pr ?? bulkPartial.pr,
                  ports: parsed.ports.length > 0 ? parsed.ports : bulkPartial.ports,
                }
              : parsed;
            this.sidebarCache.set(ws.ref, {
              sidebar: merged,
              fetchedAt: Date.now(),
              fetchedGen: requiredGen,
            });
            ws.sidebar = merged;
            ws.status = deriveWorkspaceStatus(ws.sidebar, ws.unreadCount);
            return true;
          } catch {
            if (bulkPartial) {
              this.sidebarCache.set(ws.ref, {
                sidebar: bulkPartial,
                fetchedAt: Date.now(),
                fetchedGen: requiredGen,
              });
              ws.sidebar = bulkPartial;
              ws.status = deriveWorkspaceStatus(ws.sidebar, ws.unreadCount);
              return true;
            }
            const fallback: SidebarMetadata = {
              available: false,
              cwd: ws.sidebar.cwd,
              gitBranch: ws.sidebar.gitBranch,
              ports: [],
              progress: null,
              statuses: [],
              agents: [],
              logs: [],
            };
            ws.sidebar = fallback;
            ws.status = deriveWorkspaceStatus(fallback, ws.unreadCount);
            return false;
          }
        };

        if (awaitSidebars) {
          await runWithConcurrency(remainingForCli, SIDEBAR_CONCURRENCY, hydrateOne);
        } else {
          // Non-blocking fast first-paint: immediately use bulk socket snapshot / prior cached sidebar,
          // and hydrate full CLI sidebar-state asynchronously in the background.
          const toHydrate: typeof remainingForCli = [];
          for (const item of remainingForCli) {
            const prev = this.sidebarCache.get(item.ws.ref)?.sidebar;
            if (item.bulkPartial && prev) {
              item.ws.sidebar = {
                ...prev,
                cwd: item.bulkPartial.cwd ?? prev.cwd,
                gitBranch: item.bulkPartial.gitBranch ?? prev.gitBranch,
                pr: item.bulkPartial.pr ?? prev.pr,
                ports: item.bulkPartial.ports.length > 0 ? item.bulkPartial.ports : prev.ports,
              };
              item.ws.status = deriveWorkspaceStatus(item.ws.sidebar, item.ws.unreadCount);
            } else if (item.bulkPartial) {
              item.ws.sidebar = item.bulkPartial;
              item.ws.status = deriveWorkspaceStatus(item.ws.sidebar, item.ws.unreadCount);
            } else if (prev) {
              item.ws.sidebar = prev;
              item.ws.status = deriveWorkspaceStatus(item.ws.sidebar, item.ws.unreadCount);
            }
            if (!this.sidebarHydrationInFlight.has(item.ws.ref)) {
              this.sidebarHydrationInFlight.add(item.ws.ref);
              toHydrate.push(item);
            }
          }
          if (toHydrate.length > 0) {
            const onHydrated = options?.onSidebarsHydrated;
            void (async () => {
              let anyUpdated = false;
              try {
                await runWithConcurrency(toHydrate, SIDEBAR_CONCURRENCY, async (item) => {
                  try {
                    const updated = await hydrateOne(item);
                    if (updated) anyUpdated = true;
                  } finally {
                    this.sidebarHydrationInFlight.delete(item.ws.ref);
                  }
                });
              } finally {
                for (const item of toHydrate) {
                  this.sidebarHydrationInFlight.delete(item.ws.ref);
                }
                if (anyUpdated && onHydrated) {
                  onHydrated();
                }
              }
            })();
          }
        }
      }
    }

    return {
      revision: computeStateRevision(health, workspaces, notifications, {
        stale: notificationsStale,
      }),
      timestamp: new Date().toISOString(),
      ...(notificationsStale ? { staleSince: new Date().toISOString() } : {}),
      health,
      workspaces,
      notifications,
    };
  }

  private async refreshWorkspaceGeometry(
    wsKey: string,
    targetWorkspace: string | undefined,
    priority: LimiterPriority
  ): Promise<void> {
    const existing = this.workspaceGeometryInFlight.get(wsKey);
    if (existing) return existing;

    const requiredGen = Math.max(
      this.allGeometryGen,
      this.workspaceGeometryDirtyGen.get(wsKey) ?? 0
    );

    const task = (async () => {
      try {
        const sockParams: Record<string, unknown> = targetWorkspace
          ? { workspace_id: targetWorkspace }
          : {};
        let raw: unknown = null;
        const sock = await this.trySocketRead('pane.list', sockParams, 2500, priority);
        if (sock.ok) {
          raw = sock.result;
        } else if (sock.unsupported) {
          // Direct socket is live but does not expose pane.list; avoid spawning CLI on every read.
          this.workspaceGeometryFetched.set(wsKey, {
            fetchedAt: Date.now(),
            fetchedGen: requiredGen,
            unsupported: true,
          });
          return;
        } else {
          const args = ['list-panes'];
          if (targetWorkspace) args.push('--workspace', targetWorkspace);
          raw = await this.runJson(args, 3000);
        }
        const parsed = normalizePaneGeometry(raw);
        const now = Date.now();
        for (const [id, geom] of parsed.entries()) {
          const entry = { ...geom, fetchedAt: now };
          this.surfaceGeometryCache.set(id, entry);
          const mappedRef = this.surfaceRefByUuid.get(id);
          if (mappedRef) this.surfaceGeometryCache.set(mappedRef, entry);
          const mappedUuid = this.surfaceUuidByRef.get(id);
          if (mappedUuid) this.surfaceGeometryCache.set(mappedUuid, entry);
        }
        this.workspaceGeometryFetched.set(wsKey, { fetchedAt: now, fetchedGen: requiredGen });
      } catch (err) {
        if (err instanceof CmuxSocketAuthError) throw err;
        // Back off briefly after pane.list rate-limit/transient failures so interactive reads
        // don't immediately double socket RPC traffic on the next 350ms poll.
        const now = Date.now();
        this.workspaceGeometryFetched.set(wsKey, {
          fetchedAt: now,
          fetchedGen: requiredGen,
          retryAfter: now + GEOMETRY_ERROR_BACKOFF_MS,
        });
      }
    })().finally(() => {
      if (this.workspaceGeometryInFlight.get(wsKey) === task) {
        this.workspaceGeometryInFlight.delete(wsKey);
      }
    });

    this.workspaceGeometryInFlight.set(wsKey, task);
    return task;
  }

  private async resolveSurfaceGeometry(
    workspace: string | undefined,
    surface: string,
    priority: LimiterPriority
  ): Promise<SurfaceGeometry | undefined> {
    const lookupCached = (): SurfaceGeometry | undefined => {
      const direct = this.surfaceGeometryCache.get(surface);
      if (direct) return { columns: direct.columns, rows: direct.rows };
      const uuid = this.surfaceUuidByRef.get(surface);
      if (uuid) {
        const byUuid = this.surfaceGeometryCache.get(uuid);
        if (byUuid) return { columns: byUuid.columns, rows: byUuid.rows };
      }
      return undefined;
    };

    // Background activity probes do not need to pay for pane.list refreshes
    if (priority === 'background') {
      return lookupCached();
    }

    const wsRef = workspace ?? this.surfaceWorkspaceByRef.get(surface);
    const wsKey = wsRef ?? '_default';
    const targetWorkspace = this.resolveWorkspaceId(wsRef);
    const requiredGen = Math.max(
      this.allGeometryGen,
      this.workspaceGeometryDirtyGen.get(wsKey) ?? 0
    );
    const fetched = this.workspaceGeometryFetched.get(wsKey);
    const now = Date.now();
    if (fetched?.retryAfter && now < fetched.retryAfter) {
      return lookupCached();
    }
    const cachedGeom = lookupCached();
    const ttlMs = this.eventStreamActive ? GEOMETRY_CACHE_TTL_MS : GEOMETRY_POLL_TTL_MS;
    const isFresh =
      fetched !== undefined &&
      !fetched.retryAfter &&
      fetched.fetchedGen >= requiredGen &&
      (fetched.unsupported === true
        ? now - fetched.fetchedAt < ttlMs
        : cachedGeom !== undefined
          ? now - fetched.fetchedAt < ttlMs
          : now - fetched.fetchedAt < GEOMETRY_MISS_TTL_MS);

    if (!isFresh) {
      await this.refreshWorkspaceGeometry(wsKey, targetWorkspace, priority);
      return lookupCached();
    }
    return cachedGeom;
  }

  async readScreen(params: ReadScreenOptions): Promise<ScreenSnapshot> {
    const lines = Math.max(20, Math.min(params.lines ?? 200, 1500));
    const scrollback = params.scrollback !== false;
    const priority: LimiterPriority = params.priority ?? 'interactive';
    const targetSurface = this.resolveSurfaceId(params.surface);
    const targetWorkspace = this.resolveWorkspaceId(params.workspace);

    // Resolve pane geometry in parallel with screen read (cached & invalidated on resize events)
    const geometryPromise = this.resolveSurfaceGeometry(
      params.workspace,
      params.surface,
      priority
    ).catch(() => undefined);

    // Read-first direct Unix socket path (zero CLI spawn when supported).
    // IMPORTANT: cmux 0.65.2 forces scrollback whenever `lines` / `--lines` is supplied, so omit
    // `lines` when scrollback is false and trim the viewport text locally.
    const sockParams: Record<string, unknown> = {
      surface_id: targetSurface,
      scrollback,
    };
    if (scrollback) {
      sockParams.lines = lines;
    }
    if (targetWorkspace) {
      sockParams.workspace_id = targetWorkspace;
    }

    const trimViewportTail = (raw: string): string => {
      if (scrollback) return raw;
      const parts = raw.split('\n');
      return parts.length > lines ? parts.slice(-lines).join('\n') : raw;
    };

    const maxRateLimitRetries = priority === 'interactive' ? 2 : 0;
    const rateLimitBackoffsMs = [260, 550];
    let sockRes: { ok: true; result: Record<string, unknown> } | { ok: false } = { ok: false };
    for (let attempt = 0; ; attempt++) {
      try {
        sockRes = await this.trySocketRead<Record<string, unknown>>(
          'surface.read_text',
          sockParams,
          6000,
          priority
        );
        break;
      } catch (err) {
        if (err instanceof CmuxSocketRateLimitError && attempt < maxRateLimitRetries) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, rateLimitBackoffsMs[attempt] ?? 500);
            t.unref?.();
          });
          continue;
        }
        throw err;
      }
    }
    if (sockRes.ok && sockRes.result && typeof sockRes.result === 'object') {
      let decodedText = '';
      if (typeof sockRes.result.text === 'string') {
        decodedText = sockRes.result.text;
      } else if (typeof sockRes.result.text_base64 === 'string') {
        decodedText = Buffer.from(sockRes.result.text_base64, 'base64').toString('utf8');
      }
      decodedText = trimViewportTail(decodedText);
      let truncated = sockRes.result.truncated === true;
      if (Buffer.byteLength(decodedText, 'utf8') > SCREEN_MAX_STDOUT_BYTES) {
        decodedText = Buffer.from(decodedText, 'utf8')
          .subarray(0, SCREEN_MAX_STDOUT_BYTES)
          .toString('utf8');
        truncated = true;
      }
      const geom = await geometryPromise;
      return {
        workspaceRef: params.workspace,
        surfaceRef: params.surface,
        text: decodedText,
        lines,
        ...(geom ? { paneWidth: geom.columns, ...(geom.rows ? { paneHeight: geom.rows } : {}) } : {}),
        truncated,
        fetchedAt: new Date().toISOString(),
        hash: hashText(decodedText),
      };
    }

    // CLI fallback (always supports full cmux behavior)
    const args = ['read-screen', '--surface', targetSurface];
    if (scrollback) {
      args.push('--scrollback', '--lines', String(lines));
    }
    if (targetWorkspace) {
      args.push('--workspace', targetWorkspace);
    }
    const { stdout: rawStdout, truncated } = await this.runCliDetailed(args, {
      timeoutMs: 6000,
      maxStdoutBytes: SCREEN_MAX_STDOUT_BYTES,
      allowTruncate: true,
      priority,
    });
    const text = trimViewportTail(rawStdout);
    const geom = await geometryPromise;
    return {
      workspaceRef: params.workspace,
      surfaceRef: params.surface,
      text,
      lines,
      ...(geom ? { paneWidth: geom.columns, ...(geom.rows ? { paneHeight: geom.rows } : {}) } : {}),
      truncated,
      fetchedAt: new Date().toISOString(),
      hash: hashText(text),
    };
  }

  async sendText(options: SendTextOptions): Promise<void> {
    return this.enqueueSurfaceMutation(options.surface, async () => {
      const targetSurface = this.resolveSurfaceId(options.surface);
      const targetWorkspace = this.resolveWorkspaceId(options.workspace);
      const mode = options.mode ?? 'paste';
      if (mode === 'paste') {
        const args = ['paste', '--surface', targetSurface];
        if (targetWorkspace) args.push('--workspace', targetWorkspace);
        if (options.submit !== false) args.push('--submit');
        if (options.force) args.push('--force');
        args.push('-');
        await this.runCli(args, {
          stdin: options.text,
          timeoutMs: 8000,
          isMutation: true,
          priority: 'interactive',
        });
        return;
      }

      const args = ['send', '--surface', targetSurface];
      if (targetWorkspace) args.push('--workspace', targetWorkspace);
      if (options.force) args.push('--force');
      args.push('--', options.text);
      await this.runCli(args, { timeoutMs: 8000, isMutation: true, priority: 'interactive' });
    });
  }

  async sendKey(options: SendKeyOptions): Promise<void> {
    return this.enqueueSurfaceMutation(options.surface, async () => {
      const targetSurface = this.resolveSurfaceId(options.surface);
      const targetWorkspace = this.resolveWorkspaceId(options.workspace);
      const args = ['send-key', '--surface', targetSurface];
      if (targetWorkspace) args.push('--workspace', targetWorkspace);
      if (options.force !== false) args.push('--force');
      args.push('--', options.key);
      await this.runCli(args, { timeoutMs: 8000, isMutation: true, priority: 'interactive' });
    });
  }

  async selectWorkspace(workspace: string): Promise<void> {
    const targetWorkspace = this.resolveWorkspaceId(workspace) ?? workspace;
    await this.runCli(['select-workspace', '--workspace', targetWorkspace], {
      timeoutMs: 5000,
      isMutation: true,
      priority: 'interactive',
    });
  }

  async newWorkspace(options: NewWorkspaceOptions): Promise<{ raw: string }> {
    const args = ['new-workspace'];
    if (options.name) args.push('--name', options.name);
    if (options.cwd) {
      const expandedCwd =
        options.cwd === '~'
          ? os.homedir()
          : options.cwd.startsWith('~/')
            ? path.join(os.homedir(), options.cwd.slice(2))
            : options.cwd;
      args.push('--cwd', expandedCwd);
    }
    if (options.command) args.push('--command', options.command);
    const raw = (
      await this.runCli(args, { timeoutMs: 8000, isMutation: true, priority: 'interactive' })
    ).trim();
    this.markAllSidebarsDirty();
    return { raw };
  }

  async closeSurface(params: { workspace?: string; surface: string }): Promise<void> {
    const targetSurface = this.resolveSurfaceId(params.surface);
    const targetWorkspace = this.resolveWorkspaceId(params.workspace);
    const args = ['close-surface', '--surface', targetSurface];
    if (targetWorkspace) args.push('--workspace', targetWorkspace);
    await this.runCli(args, { timeoutMs: 5000, isMutation: true, priority: 'interactive' });
    this.markAllSidebarsDirty();
  }

  async markNotificationRead(params: { id?: string; workspace?: string; all?: boolean }): Promise<void> {
    const args = ['mark-notification-read'];
    if (params.all) {
      args.push('--all');
    } else if (params.id) {
      args.push('--id', params.id);
    } else if (params.workspace) {
      args.push('--workspace', this.resolveWorkspaceId(params.workspace) ?? params.workspace);
    }
    await this.runCli(args, { timeoutMs: 5000, isMutation: true, priority: 'interactive' });
    this.markNotificationsDirty();
  }

  async dismissNotification(params: { id?: string; allRead?: boolean }): Promise<void> {
    const args = ['dismiss-notification'];
    if (params.allRead) {
      args.push('--all-read');
    } else if (params.id) {
      args.push('--id', params.id);
    }
    await this.runCli(args, { timeoutMs: 5000, isMutation: true, priority: 'interactive' });
    this.markNotificationsDirty();
  }

  async clearStatus(params: { workspace: string; key: string }): Promise<void> {
    const targetWorkspace = this.resolveWorkspaceId(params.workspace) ?? params.workspace;
    await this.runCli(['clear-status', params.key, '--workspace', targetWorkspace], {
      timeoutMs: 3000,
      isMutation: true,
      priority: 'background',
    });
    this.markWorkspaceSidebarDirty(params.workspace);
  }

  startEventStream(onEvent: (event: CmuxEventFrame) => void): () => void {
    let stopped = false;
    let currentChild: ChildProcess | null = null;
    let stopSocketEvents: (() => void) | null = null;
    let retryTimer: NodeJS.Timeout | null = null;
    let backoffMs = 1500;
    let generation = 0;

    const emitParsedFrame = (frame: CmuxEventFrame) => {
      // Resolve UUIDs back to friendly refs when known
      if (!frame.workspaceRef && frame.workspaceUuid) {
        const mapped = this.workspaceRefByUuid.get(frame.workspaceUuid);
        if (mapped) frame.workspaceRef = mapped;
      }
      if (!frame.surfaceRef && frame.surfaceUuid) {
        const mapped = this.surfaceRefByUuid.get(frame.surfaceUuid);
        if (mapped) frame.surfaceRef = mapped;
      }
      this.noteEventForCache(frame);
      if (!frame.isAck && !frame.isHeartbeat) {
        onEvent(frame);
      } else if (frame.gap) {
        onEvent(frame);
      }
    };

    const scheduleReconnect = (myGen: number) => {
      this.eventStreamActive = false;
      if (stopped || myGen !== generation) return;
      if (retryTimer) clearTimeout(retryTimer);
      const delay = backoffMs;
      backoffMs = Math.min(Math.round(backoffMs * 1.5), 15_000);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delay);
      retryTimer.unref?.();
    };

    const connectCli = (myGen: number) => {
      if (stopped || myGen !== generation) return;
      const args = [...this.buildGlobalArgs(), 'events', '--reconnect', '--no-heartbeat'];
      if (typeof this.lastEventSeq === 'number' && this.lastEventSeq >= 0) {
        args.push('--after', String(this.lastEventSeq));
      }
      const child = spawn(this.config.cmuxBin, args, {
        env: this.buildEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      currentChild = child;
      this.activeChildren.add(child);
      this.eventStreamActive = true;

      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let droppingOversizedLine = false;
      let settled = false;

      child.stderr?.on('data', () => {
        // intentionally drained
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        backoffMs = 1500;
        const decoded = decoder.write(chunk);
        if (droppingOversizedLine) {
          const nl = decoded.indexOf('\n');
          if (nl === -1) return;
          buffer = decoded.slice(nl + 1);
          droppingOversizedLine = false;
        } else {
          buffer += decoded;
        }

        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line && line.length <= MAX_EVENT_LINE_BYTES) {
            try {
              const parsed = asRecord(JSON.parse(line));
              if (parsed) {
                const frame = parseEventFrameRecord(parsed);
                if (frame) {
                  emitParsedFrame(frame);
                }
              }
            } catch {
              // ignore non-JSON diagnostic lines
            }
          }
          idx = buffer.indexOf('\n');
        }

        if (buffer.length > MAX_EVENT_LINE_BYTES) {
          buffer = '';
          droppingOversizedLine = true;
        }
      });

      const handleExit = () => {
        if (settled) return;
        settled = true;
        this.activeChildren.delete(child);
        if (currentChild === child) {
          currentChild = null;
        }
        scheduleReconnect(myGen);
      };

      child.on('error', handleExit);
      child.on('close', handleExit);
    };

    const connect = async () => {
      if (stopped) return;
      const myGen = ++generation;

      // Try direct Unix socket events.stream first when socket path is configured
      if (this.canUseSocket()) {
        try {
          const stopFn = await this.socketClient.subscribeEvents(
            { afterSeq: this.lastEventSeq },
            (frame) => {
              backoffMs = 1500;
              emitParsedFrame(frame);
            },
            () => {
              stopSocketEvents = null;
              scheduleReconnect(myGen);
            }
          );
          if (stopped || myGen !== generation) {
            stopFn();
            return;
          }
          stopSocketEvents = stopFn;
          this.eventStreamActive = true;
          backoffMs = 1500;
          return;
        } catch (err) {
          if (
            !(err instanceof CmuxSocketUnsupportedError) &&
            !(err instanceof CmuxSocketTransportError)
          ) {
            // Do not bypass auth/policy denials or non-transport RPC errors by falling back to CLI
            scheduleReconnect(myGen);
            return;
          }
          // Fall back cleanly to CLI events stream only on transport or unsupported errors
        }
      }

      connectCli(myGen);
    };

    void connect();

    return () => {
      stopped = true;
      generation++;
      this.eventStreamActive = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (stopSocketEvents) {
        const stopFn = stopSocketEvents;
        stopSocketEvents = null;
        stopFn();
      }
      const child = currentChild;
      currentChild = null;
      if (child) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        const escalate = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1000);
        escalate.unref();
      }
    };
  }

  async dispose(): Promise<void> {
    this.socketClient.dispose();
    const children = Array.from(this.activeChildren);
    if (children.length === 0) return;

    for (const child of children) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }

    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        for (const child of this.activeChildren) {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }
        resolve();
      }, 1500);
      deadline.unref();

      let remaining = children.length;
      const doneOne = () => {
        remaining--;
        if (remaining <= 0) {
          clearTimeout(deadline);
          resolve();
        }
      };
      for (const child of children) {
        if (child.exitCode !== null) {
          doneOne();
        } else {
          child.once('close', doneOne);
        }
      }
    });
  }
}
