import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  AUTH_COOKIE_NAME,
  SessionStore,
  buildClearSessionCookie,
  buildSessionCookie,
  checkAuth,
  checkTailscaleAllowlist,
  computeTokenFingerprint,
  defaultSessionStatePath,
  isDirectLocalManagementBearer,
  isDirectLocalRequest,
  isHostAllowed,
  isOriginAllowed,
  parseCookies,
  safeTokenEquals,
} from './auth.ts';
import {
  classifySurfaceRole,
  detectAgentScreen,
  detectTerminalActivity,
  hashActivityTail,
} from './activity.ts';
import { extractAgentBrief } from './brief.ts';
import { CaffeinateController } from './caffeinate.ts';
import { computeStateRevision, normalizeAgentState } from './cmux.ts';
import { CmuxSocketRateLimitError } from './cmux-socket.ts';
import type { AppConfig } from './config.ts';
import { disposeGitProcesses, getGitDiff } from './git.ts';
import { sharedProcessLimiter } from './limiter.ts';
import { WebPushManager, type PushPayload } from './push.ts';
import { computeScreenDelta } from './screen-delta.ts';
import { TermPrismManager } from './termprism.ts';
import { BRIDGE_VERSION } from './version.ts';
import {
  AmbiguousMutationError,
  type AgentActivityState,
  type AgentBrief,
  type CmuxClient,
  type ScreenSnapshot,
  type StateSnapshot,
  type WorkspaceSummary,
} from './types.ts';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg']);

const STATIC_ALLOWLIST = new Set([
  '/index.html',
  '/app.js',
  '/styles.css',
  '/sw.js',
  '/manifest.webmanifest',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/icon-512.png',
]);

const MAX_BODY_BYTES = 256 * 1024;
const STATE_CACHE_TTL_MS = 5000;
const MIN_STATE_REFRESH_MS = 750;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const MAX_SSE_STALL_MS = 10_000;
const IDLE_POLLS_BEFORE_BACKOFF = 8;
const ACTIVE_STREAM_PROBE_YIELD_MS = 2000;
const INTERACTIVE_SELECT_PROBE_YIELD_MS = 2500;
const SELECT_INLINE_SCREEN_WAIT_MS = 1200;
const SELECT_INLINE_PRISM_WAIT_MS = 350;
const PRISM_STREAM_MIN_INTERVAL_MS = 450;
const SHUTDOWN_DEADLINE_MS = 2000;
const SURFACE_PROBE_TTL_MS = 8000;
const SURFACE_PROBE_FAILURE_BACKOFF_MS = 15_000;
const SURFACE_PROBE_RATE_LIMIT_PAUSE_MS = 5000;
const SURFACE_PROBE_SPACING_MS = 250;
const SURFACE_RECENT_CHANGE_MS = 8000;
const SURFACE_WORKING_STALE_MS = 25_000;
const DEFAULT_WORKING_TO_IDLE_DWELL_MS = 4500;
const DEFAULT_MIN_WORKING_FOR_DONE_MS = 3000;
const MAX_PROBED_AGENT_SURFACES = 12;
const SURFACE_PROBE_CONCURRENCY = 1;
const SCREEN_RATE_LIMIT_RETRY_MS = 800;
const DEFAULT_STALE_STATUS_CLEAR_MS = 30_000;
const STALE_STATUS_CLEAR_COOLDOWN_MS = 60_000;
const POST_WRITE_BURST_DELAYS_MS = [90, 220, 420];
const MAX_BRIEF_CACHE_ENTRIES = 64;
const PUSH_BG_POLL_MS = 10_000;
const PUSH_WORKSPACE_COOLDOWN_MS = 15_000;

interface PendingPushAlert {
  workspaceRef: string;
  title: string;
  body: string;
  tag: string;
  surface?: string;
  urgency: 'normal' | 'high';
}

interface SseClient {
  id: number;
  clientId: string;
  tabId?: string;
  res: http.ServerResponse;
  identity: string;
  sessionId?: string;
  workspace?: string;
  surface?: string;
  lines: number;
  selectionGen: number;
  wantBrief: boolean;
  wantDelta: boolean;
  wantCmuxEvents: boolean;
  wantPrism: boolean;
  lastStateRevision?: string;
  lastScreenSurface?: string;
  lastScreenHash?: string;
  lastScreenRev: number;
  lastScreenLines?: string[];
  lastPrismSurface?: string;
  lastPrismHash?: string;
  lastPrismPaneWidth?: number | null;
  lastPrismRev?: number;
  lastPrismSentAt: number;
  prismTimer?: NodeJS.Timeout | null;
  pendingPrismInput?: {
    rawScreen: ScreenSnapshot;
    rev: number;
    force: boolean;
  };
  draining: boolean;
  stalledSince: number | null;
  pendingStateFrame?: string;
  pendingPrismFrame?: string;
  pendingScreen?:
    | {
        kind: 'screen';
        frame: string;
        meta: {
          surfaceRef: string;
          hash: string;
          rev: number;
          lines: string[];
        };
      }
    | {
        kind: 'error';
        frame: string;
        surfaceRef: string;
      };
  pendingEvents: string[];
}

interface ScreenReadResult {
  rev: number;
  rawScreen: ScreenSnapshot;
  linesArr: string[];
}

interface ScreenKeyState {
  key: string;
  workspace?: string;
  surface: string;
  lines: number;
  inFlight?: Promise<ScreenReadResult>;
  timer: NodeJS.Timeout | null;
  dirtyGen: number;
  completedGen: number;
  burstDelays: number[];
  lastRev: number;
  lastHash?: string;
  lastLines?: string[];
  lastSnapshot?: ScreenSnapshot;
  unchangedCount: number;
  rateLimitLevel: number;
  lastChangedAt: number;
  nextPollAt: number;
}

interface CachedStaticAsset {
  mtimeMs: number;
  size: number;
  mime: string;
  etagBase: string;
  raw: Buffer;
  gzip?: Buffer;
  br?: Buffer;
}

class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function formatSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function requireJsonContentType(req: http.IncomingMessage): void {
  const ct = req.headers['content-type'];
  const mediaType = typeof ct === 'string' ? ct.split(';')[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

const MAX_DIR_SUGGESTIONS = 24;
const MAX_DIR_STAT_CANDIDATES = 80;

function expandTildePath(raw: string, homeDir: string): string {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/')) return path.resolve(homeDir, raw.slice(2));
  if (raw.startsWith('/')) return path.resolve(raw);
  return path.resolve(homeDir, raw);
}

function collapseHomePath(absPath: string, homeDir: string): string {
  if (absPath === homeDir) return '~';
  const homePrefix = homeDir.endsWith(path.sep) ? homeDir : `${homeDir}${path.sep}`;
  if (absPath.startsWith(homePrefix)) {
    return `~/${absPath.slice(homePrefix.length)}`;
  }
  return absPath;
}

interface DirSuggestionsResult {
  ok: true;
  parent: string;
  prefix: string;
  exists: boolean;
  entries: Array<{ name: string; path: string }>;
}

async function listDirectorySuggestions(
  rawQuery: string | null,
  options: { mockMode: boolean; workspaces: WorkspaceSummary[] }
): Promise<DirSuggestionsResult> {
  const homeDir = os.homedir();
  const trimmed = (rawQuery ?? '').trim();

  if (options.mockMode) {
    const mockDirs = new Set<string>([
      '~/Documents/GitHub/api-refactor',
      '~/Documents/GitHub/cmux',
      '~/Documents/GitHub/docs-site',
      '~/Documents/GitHub/relay-pwa',
      '~/Documents/GitHub/stock-analyzer',
      '~/Projects/sandbox',
    ]);
    for (const ws of options.workspaces) {
      if (ws.sidebar?.cwd) {
        mockDirs.add(collapseHomePath(expandTildePath(ws.sidebar.cwd, homeDir), homeDir));
      }
    }
    const query = trimmed || '~/Documents/GitHub/';
    const normalizedQuery = query === '~' ? '~/' : query;
    const isBrowseInside = normalizedQuery.endsWith('/');
    const parent = isBrowseInside
      ? normalizedQuery.replace(/\/+$/, '') || '~'
      : normalizedQuery.includes('/')
        ? normalizedQuery.slice(0, normalizedQuery.lastIndexOf('/')) || '~'
        : '~';
    const prefix = isBrowseInside
      ? ''
      : normalizedQuery.includes('/')
        ? normalizedQuery.slice(normalizedQuery.lastIndexOf('/') + 1)
        : normalizedQuery;
    const prefixLower = prefix.toLowerCase();
    const childNames = new Map<string, string>();
    const parentPrefix = parent === '/' ? '/' : `${parent}/`;
    for (const dir of mockDirs) {
      if (!dir.startsWith(parentPrefix)) continue;
      const rest = dir.slice(parentPrefix.length);
      const firstSeg = rest.split('/')[0];
      if (!firstSeg) continue;
      if (prefixLower && !firstSeg.toLowerCase().includes(prefixLower)) continue;
      const childPath = parent === '/' ? `/${firstSeg}` : `${parent}/${firstSeg}`;
      childNames.set(firstSeg, childPath);
    }
    const entries = [...childNames.entries()]
      .sort(([a], [b]) => {
        if (prefixLower) {
          const aStarts = a.toLowerCase().startsWith(prefixLower) ? 0 : 1;
          const bStarts = b.toLowerCase().startsWith(prefixLower) ? 0 : 1;
          if (aStarts !== bStarts) return aStarts - bStarts;
        }
        return a.localeCompare(b);
      })
      .slice(0, MAX_DIR_SUGGESTIONS)
      .map(([name, dirPath]) => ({ name, path: dirPath }));
    const cleanedTarget = query.replace(/\/+$/, '') || '~';
    const exists =
      cleanedTarget === '~' ||
      cleanedTarget === '~/Documents/GitHub' ||
      cleanedTarget === '~/Projects' ||
      mockDirs.has(cleanedTarget);
    return { ok: true, parent, prefix, exists, entries };
  }

  let browseDir: string;
  let prefix = '';
  let targetAbs: string;

  if (!trimmed || trimmed === '~' || trimmed === '~/') {
    browseDir = homeDir;
    targetAbs = homeDir;
  } else if (trimmed.endsWith('/')) {
    browseDir = expandTildePath(trimmed, homeDir);
    targetAbs = browseDir;
  } else {
    targetAbs = expandTildePath(trimmed, homeDir);
    browseDir = path.dirname(targetAbs);
    prefix = path.basename(targetAbs);
  }

  let exists = false;
  try {
    const targetStat = await fs.stat(targetAbs);
    exists = targetStat.isDirectory();
  } catch {
    exists = false;
  }

  let dirents: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }> = [];
  try {
    dirents = await fs.readdir(browseDir, { withFileTypes: true });
  } catch {
    return {
      ok: true,
      parent: collapseHomePath(browseDir, homeDir),
      prefix,
      exists,
      entries: [],
    };
  }

  const showDotfiles = prefix.startsWith('.');
  const prefixLower = prefix.toLowerCase();
  const candidates: Array<{ name: string; fullPath: string; isSymlink: boolean }> = [];

  for (const d of dirents) {
    if (!showDotfiles && d.name.startsWith('.')) continue;
    if (prefixLower && !d.name.toLowerCase().includes(prefixLower)) continue;
    if (d.isDirectory() || d.isSymbolicLink()) {
      candidates.push({
        name: d.name,
        fullPath: path.join(browseDir, d.name),
        isSymlink: d.isSymbolicLink() && !d.isDirectory(),
      });
    }
  }

  // Sort prefix matches ahead of substring matches before stat-capping.
  candidates.sort((a, b) => {
    if (prefixLower) {
      const aStarts = a.name.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      const bStarts = b.name.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
    }
    return a.name.localeCompare(b.name);
  });

  const statSlice = candidates.slice(0, MAX_DIR_STAT_CANDIDATES);
  const verified: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

  await Promise.all(
    statSlice.map(async (item) => {
      try {
        const st = await fs.stat(item.fullPath);
        if (!st.isDirectory()) return;
        verified.push({ name: item.name, fullPath: item.fullPath, mtimeMs: st.mtimeMs });
      } catch {
        // Skip broken symlinks or unreadable directories
      }
    })
  );

  verified.sort((a, b) => {
    if (prefixLower) {
      const aStarts = a.name.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      const bStarts = b.name.toLowerCase().startsWith(prefixLower) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.name.localeCompare(b.name);
    }
    // Unfiltered: surface most recently active folders first
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.name.localeCompare(b.name);
  });

  return {
    ok: true,
    parent: collapseHomePath(browseDir, homeDir),
    prefix,
    exists,
    entries: verified.slice(0, MAX_DIR_SUGGESTIONS).map((item) => ({
      name: item.name,
      path: collapseHomePath(item.fullPath, homeDir),
    })),
  };
}

function negotiateEncoding(
  acceptEncodingHeader: string | string[] | undefined,
  asset: CachedStaticAsset
): 'br' | 'gzip' | 'identity' {
  const header = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader ?? '';
  if (!header) return 'identity';

  let brAllowed = false;
  let gzipAllowed = false;
  for (const part of header.toLowerCase().split(',')) {
    const [rawEnc, ...params] = part.trim().split(';');
    const enc = rawEnc.trim();
    if (!enc) continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split('=');
      if (k === 'q' && v !== undefined) {
        const parsed = Number.parseFloat(v);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q <= 0) continue;
    if (enc === 'br') brAllowed = true;
    if (enc === 'gzip') gzipAllowed = true;
  }

  if (brAllowed && asset.br) return 'br';
  if (gzipAllowed && asset.gzip) return 'gzip';
  return 'identity';
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  if (raw.trim() === '*') return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, '');
  const target = normalize(etag);
  return raw.split(',').some((candidate) => normalize(candidate) === target);
}

export interface BridgeMetrics {
  bridgeEpoch: string;
  sseClients: number;
  screenWatchers: number;
  screenReads: number;
  screenDeltasSent: number;
  screenFullSent: number;
  screenBytesSent: number;
  stateBroadcasts: number;
  backgroundProbes: number;
  briefComputations: number;
  briefCacheHits: number;
  staticCacheHits: number;
  selectSwitches: number;
  clientMetrics?: Record<string, number>;
}

export interface BridgeServer {
  server: http.Server;
  sessions: SessionStore;
  bridgeEpoch: string;
  getMetrics(): BridgeMetrics;
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
  start(options?: { socketPath?: string }): Promise<{ host: string; port: number; socketPath?: string }>;
  stop(): Promise<void>;
}

export interface BridgeServerOptions {
  staleStatusClearMs?: number;
  postWriteBurstDelaysMs?: number[];
  pushManager?: WebPushManager;
  termprism?: TermPrismManager;
  pushBgPollMs?: number;
  pushCooldownMs?: number;
  surfaceRecentChangeMs?: number;
  workingToIdleDwellMs?: number;
  minWorkingForDoneMs?: number;
}

export function createBridgeServer(
  config: AppConfig,
  client: CmuxClient,
  options: BridgeServerOptions = {}
): BridgeServer {
  const bridgeEpoch = crypto.randomBytes(8).toString('hex');
  const staleStatusClearMs = options.staleStatusClearMs ?? DEFAULT_STALE_STATUS_CLEAR_MS;
  const burstDelaysTemplate = options.postWriteBurstDelaysMs ?? POST_WRITE_BURST_DELAYS_MS;
  const pushBgPollMs = options.pushBgPollMs ?? PUSH_BG_POLL_MS;
  const pushCooldownMs = options.pushCooldownMs ?? PUSH_WORKSPACE_COOLDOWN_MS;
  const surfaceRecentChangeMs = options.surfaceRecentChangeMs ?? SURFACE_RECENT_CHANGE_MS;
  const workingToIdleDwellMs =
    options.workingToIdleDwellMs ?? (config.mockMode ? 0 : DEFAULT_WORKING_TO_IDLE_DWELL_MS);
  const minWorkingForDoneMs =
    options.minWorkingForDoneMs ?? (config.mockMode ? 0 : DEFAULT_MIN_WORKING_FOR_DONE_MS);

  const sseClients = new Map<number, SseClient>();
  const sseClientsByToken = new Map<string, SseClient>();
  const pendingSseByIdentity = new Map<string, number>();
  let pendingSseTotal = 0;
  const screenStates = new Map<string, ScreenKeyState>();
  const caffeinate = new CaffeinateController({ mockMode: config.mockMode });
  const termprism =
    options.termprism ??
    new TermPrismManager({
      assetsDir: config.termprismDir,
      model: config.termprismModel,
    });
  const pushManager =
    options.pushManager ??
    new WebPushManager({
      statePath: config.pushStatePath ?? (config.mockMode ? null : undefined),
    });
  const justFinishedWorkspaces = new Set<string>();
  const prevWorkspacePushStatus = new Map<
    string,
    { status: AgentActivityState; unreadCount: number }
  >();
  const lastPushSentByWorkspace = new Map<string, number>();
  let pushSeeded = false;
  let lastBgPushPollAt = 0;
  let bgPushCheckRunning = false;
  const workspaceAllIdleSince = new Map<string, number>();
  const workspaceWorkingSince = new Map<string, number>();
  const workspaceIdlePendingSince = new Map<string, number>();
  const lastStaleClearAt = new Map<string, number>();
  const probeFailureBackoffUntil = new Map<string, number>();
  const briefCache = new Map<string, AgentBrief>();
  const staticAssetCache = new Map<string, CachedStaticAsset>();
  let probeRoundRobinCursor = 0;

  const surfaceActivityMap = new Map<
    string,
    {
      lastTailHash: string;
      lastChangedAt: number;
      detected: AgentActivityState;
      isAgentScreen: boolean;
      probedAt: number;
    }
  >();

  const metrics = {
    screenReads: 0,
    screenDeltasSent: 0,
    screenFullSent: 0,
    screenBytesSent: 0,
    stateBroadcasts: 0,
    backgroundProbes: 0,
    briefComputations: 0,
    briefCacheHits: 0,
    staticCacheHits: 0,
    selectSwitches: 0,
  };

  function isWorkspaceActivelyViewed(wsRef: string): boolean {
    for (const sub of sseClients.values()) {
      if (sub.workspace === wsRef) return true;
    }
    return false;
  }

  function resolveCanonicalWorkspaceRef(workspaceRef: string): string {
    const match = cachedState?.workspaces.find(
      (w) => w.ref === workspaceRef || w.uuid === workspaceRef
    );
    return match?.ref ?? workspaceRef;
  }

  function syncCachedStateAfterSeenChange(): void {
    cachedStateAt = 0;
    if (!cachedState) return;
    let changed = false;
    for (const ws of cachedState.workspaces) {
      const nextJustFinished = justFinishedWorkspaces.has(ws.ref);
      if (Boolean(ws.justFinished) !== nextJustFinished) {
        ws.justFinished = nextJustFinished;
        changed = true;
      }
    }
    if (changed) {
      const badgeCount = computeBadgeCount(cachedState.workspaces);
      cachedState = {
        ...cachedState,
        badgeCount,
        revision: computeStateRevision(
          cachedState.health,
          cachedState.workspaces,
          cachedState.notifications,
          {
            caffeinate: Boolean(cachedState.caffeinate?.active),
            badgeCount,
            stale: Boolean(cachedState.staleSince),
            enrichmentPending: Boolean(cachedState.enrichmentPending),
          }
        ),
      };
      if (sseClients.size > 0) {
        pushStateToClients(cachedState, false);
      }
    }
  }

  function markWorkspaceSeen(workspaceRef?: string): void {
    if (!workspaceRef) return;
    const canonical = resolveCanonicalWorkspaceRef(workspaceRef);
    const removed =
      justFinishedWorkspaces.delete(canonical) || justFinishedWorkspaces.delete(workspaceRef);
    if (removed) {
      syncCachedStateAfterSeenChange();
      scheduleStateBroadcast();
    }
  }

  function computeBadgeCount(workspaces: WorkspaceSummary[]): number {
    let count = 0;
    for (const ws of workspaces) {
      if (ws.status === 'needs_input' || ws.unreadCount > 0 || justFinishedWorkspaces.has(ws.ref)) {
        count += 1;
      }
    }
    return count;
  }

  function dispatchPushAlerts(alerts: PendingPushAlert[], badgeCount: number): void {
    if (shuttingDown || alerts.length === 0) return;
    if (!pushManager.hasSubscriptions() || sseClients.size > 0) return;

    const now = Date.now();
    for (const alert of alerts) {
      const lastSent = lastPushSentByWorkspace.get(alert.workspaceRef) ?? 0;
      if (now - lastSent < pushCooldownMs) continue;
      lastPushSentByWorkspace.set(alert.workspaceRef, now);
      void pushManager
        .sendToAll({
          title: alert.title,
          body: alert.body,
          badge: Math.max(1, badgeCount),
          tag: alert.tag,
          workspace: alert.workspaceRef,
          surface: alert.surface,
          urgency: alert.urgency,
        })
        .catch(() => {
          // Best-effort push delivery
        });
    }
  }

  function recordSurfaceSample(surfaceRef: string, text: string): boolean {
    const now = Date.now();
    // Canonical tail hash ensures 35-line probes and 200-line screen reads compare identical windows
    const tailHash = hashActivityTail(text);
    const prev = surfaceActivityMap.get(surfaceRef);
    const prevDetected = prev?.detected;
    const prevIsAgent = prev?.isAgentScreen;
    let lastChangedAt = prev?.lastChangedAt ?? 0;
    if (prev && prev.lastTailHash !== tailHash) {
      lastChangedAt = now;
    }
    const recentlyChanged = lastChangedAt > 0 && now - lastChangedAt <= surfaceRecentChangeMs;
    const detected = detectTerminalActivity(text, { recentlyChanged });
    const isAgentScreen = detectAgentScreen(text);
    surfaceActivityMap.set(surfaceRef, {
      lastTailHash: tailHash,
      lastChangedAt,
      detected,
      isAgentScreen,
      probedAt: now,
    });
    const activityChanged = prevDetected !== undefined && prevDetected !== detected;
    const roleChanged =
      prevIsAgent !== undefined ? prevIsAgent !== isAgentScreen : isAgentScreen;
    return activityChanged || roleChanged;
  }

  function applyActivityAndFinalize(
    rawSnap: StateSnapshot,
    enrichmentPending: boolean
  ): StateSnapshot {
    const now = Date.now();
    const liveRefs = new Set<string>();
    const liveWorkspaceRefs = new Set<string>();

    for (const ws of rawSnap.workspaces) {
      liveWorkspaceRefs.add(ws.ref);
      let anyAgentWorking = false;
      let anyAgentNeedsInput = false;
      let totalAgentCount = 0;
      let probedAgentCount = 0;

      for (const surf of ws.surfaces) {
        liveRefs.add(surf.ref);
        const probed = surfaceActivityMap.get(surf.ref);
        surf.role = classifySurfaceRole(surf, ws.sidebar, {
          isAgentScreen: probed?.isAgentScreen,
        });
        const sidebarAgent = ws.sidebar?.agents?.find((a) => a.surfaceRef === surf.ref);
        let activity: AgentActivityState = 'idle';

        if (
          sidebarAgent &&
          (sidebarAgent.status === 'needs_input' || sidebarAgent.status === 'working')
        ) {
          activity = sidebarAgent.status;
        } else if (probed) {
          const stillRecentlyChanged =
            probed.lastChangedAt > 0 && now - probed.lastChangedAt <= surfaceRecentChangeMs;
          // Use a stale grace window well above SURFACE_PROBE_TTL_MS so a working surface
          // never falsely decays to idle right at the 8s re-probe boundary before the probe runs.
          if (
            probed.detected === 'working' &&
            !stillRecentlyChanged &&
            now - probed.probedAt > SURFACE_WORKING_STALE_MS
          ) {
            activity = 'idle';
          } else {
            activity = probed.detected;
          }
        } else if (sidebarAgent) {
          activity = sidebarAgent.status;
        }

        surf.activity = activity;
        if (surf.role === 'agent') {
          totalAgentCount++;
          if (probed) probedAgentCount++;
          if (activity === 'needs_input') anyAgentNeedsInput = true;
          else if (activity === 'working') anyAgentWorking = true;
        }
      }

      const allAgentsConfirmedIdle =
        totalAgentCount > 0 &&
        probedAgentCount === totalAgentCount &&
        !anyAgentWorking &&
        !anyAgentNeedsInput &&
        ws.unreadCount === 0;

      if (anyAgentNeedsInput || ws.unreadCount > 0 || ws.status === 'needs_input') {
        ws.status = 'needs_input';
        workspaceAllIdleSince.delete(ws.ref);
      } else if (anyAgentWorking) {
        ws.status = 'working';
        workspaceAllIdleSince.delete(ws.ref);
      } else if (allAgentsConfirmedIdle) {
        if (ws.status === 'working') {
          ws.status = 'idle';
        }
        const idleSince = workspaceAllIdleSince.get(ws.ref) ?? now;
        if (!workspaceAllIdleSince.has(ws.ref)) {
          workspaceAllIdleSince.set(ws.ref, idleSince);
        }
        if (
          rawSnap.health.cmuxReachable &&
          typeof client.clearStatus === 'function' &&
          now - idleSince >= staleStatusClearMs
        ) {
          const stalePills = (ws.sidebar?.statuses ?? []).filter(
            (pill) => pill.key && normalizeAgentState(pill.value) === 'working'
          );
          for (const pill of stalePills) {
            const clearKey = `${ws.ref}:${pill.key}`;
            const prevClear = lastStaleClearAt.get(clearKey) ?? 0;
            if (now - prevClear >= STALE_STATUS_CLEAR_COOLDOWN_MS) {
              lastStaleClearAt.set(clearKey, now);
              void client
                .clearStatus({ workspace: ws.ref, key: pill.key })
                .then(() => {
                  scheduleStateBroadcast();
                })
                .catch(() => {
                  // Best-effort cleanup; cooldown prevents hammering
                });
            }
          }
        }
      } else {
        workspaceAllIdleSince.delete(ws.ref);
      }
    }

    for (const key of Array.from(surfaceActivityMap.keys())) {
      if (!liveRefs.has(key)) {
        surfaceActivityMap.delete(key);
        probeFailureBackoffUntil.delete(key);
      }
    }
    for (const wsRef of Array.from(workspaceAllIdleSince.keys())) {
      if (!liveWorkspaceRefs.has(wsRef)) {
        workspaceAllIdleSince.delete(wsRef);
      }
    }
    for (const wsRef of Array.from(workspaceWorkingSince.keys())) {
      if (!liveWorkspaceRefs.has(wsRef)) {
        workspaceWorkingSince.delete(wsRef);
      }
    }
    for (const wsRef of Array.from(workspaceIdlePendingSince.keys())) {
      if (!liveWorkspaceRefs.has(wsRef)) {
        workspaceIdlePendingSince.delete(wsRef);
      }
    }
    for (const clearKey of Array.from(lastStaleClearAt.keys())) {
      const wsRef = clearKey.slice(0, clearKey.lastIndexOf(':'));
      if (!liveWorkspaceRefs.has(wsRef)) {
        lastStaleClearAt.delete(clearKey);
      }
    }
    for (const wsRef of Array.from(justFinishedWorkspaces)) {
      if (!liveWorkspaceRefs.has(wsRef)) {
        justFinishedWorkspaces.delete(wsRef);
      }
    }

    // Hysteresis on working -> idle prevents brief streaming/tool-call pauses and
    // in-flight background probe snapshots from flapping Done · Needs Input cards on/off.
    const confirmedIdleAt = new Map<string, number>();
    if (rawSnap.health.cmuxReachable && pushSeeded) {
      for (const ws of rawSnap.workspaces) {
        const prev = prevWorkspacePushStatus.get(ws.ref);
        if (enrichmentPending) {
          if (prev?.status === 'working' && ws.status === 'idle') {
            ws.status = 'working';
          }
          continue;
        }
        if (ws.status === 'working') {
          workspaceIdlePendingSince.delete(ws.ref);
          if (!workspaceWorkingSince.has(ws.ref)) {
            workspaceWorkingSince.set(ws.ref, now);
          }
        } else if (ws.status === 'idle' && prev?.status === 'working') {
          if (workingToIdleDwellMs > 0) {
            const pendingSince = workspaceIdlePendingSince.get(ws.ref) ?? now;
            if (!workspaceIdlePendingSince.has(ws.ref)) {
              workspaceIdlePendingSince.set(ws.ref, pendingSince);
            }
            if (now - pendingSince < workingToIdleDwellMs) {
              ws.status = 'working';
            } else {
              confirmedIdleAt.set(ws.ref, pendingSince);
              workspaceIdlePendingSince.delete(ws.ref);
            }
          }
        } else {
          workspaceIdlePendingSince.delete(ws.ref);
        }
      }
    }

    for (const ws of rawSnap.workspaces) {
      if (ws.status === 'working' || ws.status === 'needs_input') {
        justFinishedWorkspaces.delete(ws.ref);
      }
    }

    const pendingAlerts: PendingPushAlert[] = [];
    if (rawSnap.health.cmuxReachable) {
      if (!pushSeeded) {
        if (!enrichmentPending) {
          prevWorkspacePushStatus.clear();
          workspaceWorkingSince.clear();
          workspaceIdlePendingSince.clear();
          for (const ws of rawSnap.workspaces) {
            prevWorkspacePushStatus.set(ws.ref, {
              status: ws.status,
              unreadCount: ws.unreadCount,
            });
            if (ws.status === 'working') {
              // Workspaces already working at startup qualify immediately when they finish
              workspaceWorkingSince.set(ws.ref, now - minWorkingForDoneMs);
            }
          }
          pushSeeded = true;
        }
      } else if (!enrichmentPending) {
        for (const wsRef of Array.from(prevWorkspacePushStatus.keys())) {
          if (!liveWorkspaceRefs.has(wsRef)) {
            prevWorkspacePushStatus.delete(wsRef);
            lastPushSentByWorkspace.delete(wsRef);
          }
        }
        for (const ws of rawSnap.workspaces) {
          const prev = prevWorkspacePushStatus.get(ws.ref);
          const primaryAgent =
            ws.surfaces.find(
              (s) => s.role === 'agent' && (s.activity === 'needs_input' || s.activity === 'working')
            ) ??
            ws.surfaces.find((s) => s.role === 'agent') ??
            ws.surfaces[0];
          const agentName = ws.sidebar?.agents?.[0]?.kind || primaryAgent?.title || 'Agent';

          const enteredNeedsInput =
            ws.status === 'needs_input' &&
            (prev ? prev.status !== 'needs_input' || ws.unreadCount > prev.unreadCount : true);
          const workingSince = workspaceWorkingSince.get(ws.ref);
          const workingEndAt = confirmedIdleAt.get(ws.ref) ?? now;
          const workingDurationMs =
            workingSince !== undefined ? Math.max(0, workingEndAt - workingSince) : Infinity;
          const finishedWorking =
            prev?.status === 'working' &&
            ws.status === 'idle' &&
            workingDurationMs >= minWorkingForDoneMs;
          if (ws.status !== 'working') {
            workspaceWorkingSince.delete(ws.ref);
          }

          if (enteredNeedsInput) {
            pendingAlerts.push({
              workspaceRef: ws.ref,
              title: ws.title,
              body: `${agentName} needs your input`,
              tag: `relay-ws-${ws.ref}`,
              surface: primaryAgent?.ref,
              urgency: 'high',
            });
          } else if (finishedWorking) {
            if (!isWorkspaceActivelyViewed(ws.ref)) {
              justFinishedWorkspaces.add(ws.ref);
            }
            pendingAlerts.push({
              workspaceRef: ws.ref,
              title: ws.title,
              body: `${agentName} is ready`,
              tag: `relay-ws-${ws.ref}`,
              surface: primaryAgent?.ref,
              urgency: 'normal',
            });
          }

          prevWorkspacePushStatus.set(ws.ref, {
            status: ws.status,
            unreadCount: ws.unreadCount,
          });
        }
      }
    }

    for (const ws of rawSnap.workspaces) {
      ws.justFinished = justFinishedWorkspaces.has(ws.ref);
    }

    const badgeCount = computeBadgeCount(rawSnap.workspaces);
    if (pendingAlerts.length > 0) {
      dispatchPushAlerts(pendingAlerts, badgeCount);
    }

    const caffState = caffeinate.getState();
    const healthWithEpoch = { ...rawSnap.health, bridgeEpoch, bridgeVersion: BRIDGE_VERSION };
    return {
      ...rawSnap,
      bridgeVersion: BRIDGE_VERSION,
      bridgeEpoch,
      enrichmentPending,
      health: healthWithEpoch,
      caffeinate: caffState,
      badgeCount,
      revision: computeStateRevision(healthWithEpoch, rawSnap.workspaces, rawSnap.notifications, {
        caffeinate: caffState.active,
        badgeCount,
        stale: Boolean(rawSnap.staleSince),
        enrichmentPending,
      }),
    };
  }

  let backgroundProbeRunning = false;
  let probeRateLimitPauseUntil = 0;
  let interactiveSelectYieldUntil = 0;

  function markInteractiveSelectActivity(): void {
    interactiveSelectYieldUntil = Math.max(
      interactiveSelectYieldUntil,
      Date.now() + INTERACTIVE_SELECT_PROBE_YIELD_MS
    );
  }

  function isRateLimitError(err: unknown): boolean {
    if (err instanceof CmuxSocketRateLimitError) return true;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /rate[\s_-]?limit/i.test(msg);
  }

  async function runSurfaceProbes(
    targets: Array<{ workspaceRef: string; surfaceRef: string }>,
    pacingMs = 0,
    yieldToInteractive = false
  ): Promise<boolean> {
    let anyChanged = false;
    let idx = 0;
    let rateLimited = false;
    const workerCount = Math.min(SURFACE_PROBE_CONCURRENCY, targets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (idx < targets.length && !shuttingDown && !rateLimited) {
          if (yieldToInteractive && Date.now() < interactiveSelectYieldUntil) break;
          const target = targets[idx++];
          if (idx > 1 && pacingMs > 0) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, pacingMs);
              t.unref?.();
            });
            if (shuttingDown || rateLimited) break;
            if (yieldToInteractive && Date.now() < interactiveSelectYieldUntil) break;
          }
          metrics.backgroundProbes += 1;
          try {
            // scrollback: false avoids cmux copying full scrollback buffers during activity probes
            const sample = await client.readScreen({
              workspace: target.workspaceRef,
              surface: target.surfaceRef,
              lines: 35,
              scrollback: false,
              priority: 'background',
            });
            probeFailureBackoffUntil.delete(target.surfaceRef);
            const changed = recordSurfaceSample(target.surfaceRef, sample.text);
            if (changed) anyChanged = true;
          } catch (err) {
            if (isRateLimitError(err)) {
              // Respect cmux's per-connection rate limit: stop this background batch and pause probes
              rateLimited = true;
              probeRateLimitPauseUntil = Date.now() + SURFACE_PROBE_RATE_LIMIT_PAUSE_MS;
              break;
            }
            // Back off repeatedly failing candidates so they don't starve healthy surfaces
            probeFailureBackoffUntil.set(
              target.surfaceRef,
              Date.now() + SURFACE_PROBE_FAILURE_BACKOFF_MS
            );
          }
        }
      })
    );
    return anyChanged;
  }

  async function enrichSnapshot(
    rawSnap: StateSnapshot,
    opts: { awaitProbes: boolean; force?: boolean }
  ): Promise<StateSnapshot> {
    const now = Date.now();
    const candidates: Array<{ workspaceRef: string; surfaceRef: string }> = [];
    const watchedSurfaces = new Set<string>();
    for (const sub of sseClients.values()) {
      if (sub.surface) watchedSurfaces.add(sub.surface);
    }

    const hasActivelyStreamingWatcher = Array.from(screenStates.values()).some(
      (st) => st.lastChangedAt > 0 && now - st.lastChangedAt < ACTIVE_STREAM_PROBE_YIELD_MS
    );
    const probesPaused =
      !opts.awaitProbes &&
      (now < probeRateLimitPauseUntil ||
        now < interactiveSelectYieldUntil ||
        (!opts.force && hasActivelyStreamingWatcher));

    let siblingDiscoveryProbes = 0;
    for (const ws of rawSnap.workspaces) {
      const wsViewed = isWorkspaceActivelyViewed(ws.ref);
      for (const surf of ws.surfaces) {
        const cached = surfaceActivityMap.get(surf.ref);
        const role = classifySurfaceRole(surf, ws.sidebar, {
          isAgentScreen: cached?.isAgentScreen,
        });
        surf.role = role;
        const isTerminal = surf.type === 'terminal' || surf.type === 'agent-session';
        const needsOneTimeSiblingProbe =
          wsViewed &&
          role === 'shell' &&
          surf.type === 'terminal' &&
          !cached &&
          siblingDiscoveryProbes < 4;
        if (
          !probesPaused &&
          rawSnap.health.cmuxReachable &&
          isTerminal &&
          (role === 'agent' || needsOneTimeSiblingProbe)
        ) {
          // Active SSE screen watchers already feed recordSurfaceSample() directly
          if (!opts.awaitProbes && watchedSurfaces.has(surf.ref)) continue;
          const backoffUntil = probeFailureBackoffUntil.get(surf.ref) ?? 0;
          if (now < backoffUntil) continue;
          if (opts.force || !cached || now - cached.probedAt >= SURFACE_PROBE_TTL_MS) {
            if (needsOneTimeSiblingProbe) siblingDiscoveryProbes++;
            candidates.push({ workspaceRef: ws.ref, surfaceRef: surf.ref });
          }
        }
      }
    }

    // Fair round-robin selection when candidate count exceeds MAX_PROBED_AGENT_SURFACES
    let toProbe = candidates;
    if (candidates.length > MAX_PROBED_AGENT_SURFACES) {
      const start = probeRoundRobinCursor % candidates.length;
      const rotated = [...candidates.slice(start), ...candidates.slice(0, start)];
      toProbe = rotated.slice(0, MAX_PROBED_AGENT_SURFACES);
      probeRoundRobinCursor = (start + MAX_PROBED_AGENT_SURFACES) % candidates.length;
    }

    if (toProbe.length > 0) {
      if (opts.awaitProbes) {
        await runSurfaceProbes(toProbe, 0);
        return applyActivityAndFinalize(rawSnap, false);
      }

      // Publish structural snapshot immediately; run probes gently paced in background
      const immediate = applyActivityAndFinalize(rawSnap, true);
      if (!backgroundProbeRunning && !shuttingDown) {
        backgroundProbeRunning = true;
        const pacingMs = config.mockMode ? 0 : SURFACE_PROBE_SPACING_MS;
        void runSurfaceProbes(toProbe, pacingMs, true)
          .then((anyChanged) => {
            if (shuttingDown || !cachedState) return;
            const prevRev = cachedState.revision;
            const updated = applyActivityAndFinalize(cachedState, false);
            cachedState = updated;
            cachedStateAt = Date.now();
            if (anyChanged || updated.revision !== prevRev) {
              pushStateToClients(updated, false);
            }
          })
          .finally(() => {
            backgroundProbeRunning = false;
          });
      }
      return immediate;
    }

    return applyActivityAndFinalize(rawSnap, false);
  }

  function clearSubscriberPrismTimer(sub: SseClient): void {
    if (sub.prismTimer) {
      clearTimeout(sub.prismTimer);
      sub.prismTimer = null;
    }
    sub.pendingPrismInput = undefined;
  }

  function dropSseClient(sub: SseClient): void {
    if (!sseClients.delete(sub.id)) return;
    clearSubscriberPrismTimer(sub);
    sseClientsByToken.delete(sub.clientId);
    pruneUnusedWatchers();
    try {
      if (!sub.res.writableEnded && !sub.res.destroyed) {
        sub.res.end();
      }
    } catch {
      // ignore
    }
  }

  const sessions = new SessionStore({
    statePath: config.sessionStatePath ?? (config.mockMode ? null : defaultSessionStatePath()),
    tokenFingerprint: config.bridgeToken ? computeTokenFingerprint(config.bridgeToken) : undefined,
    onInvalidate(sessionId) {
      for (const sub of Array.from(sseClients.values())) {
        if (sub.sessionId === sessionId) {
          dropSseClient(sub);
        }
      }
    },
  });

  let nextClientId = 1;
  let nextScreenRev = 1;
  let cachedState: StateSnapshot | null = null;
  let cachedStateAt = 0;
  let lastStateRefreshAt = 0;
  let structuralGen = 0;
  let latestCommittedGen = 0;
  let structuralFlight: Promise<{ gen: number; rawSnap: StateSnapshot }> | null = null;
  let stateDebounceTimer: NodeJS.Timeout | null = null;
  let statePollTimer: NodeJS.Timeout | null = null;
  let keepAliveTimer: NodeJS.Timeout | null = null;
  let stopEventStream: (() => void) | null = null;
  let publicDirRealPromise: Promise<string> | null = null;
  let shuttingDown = false;
  let stopPromise: Promise<void> | null = null;

  function flushSseClient(sub: SseClient): void {
    if (!sseClients.has(sub.id)) return;
    if (sub.res.writableEnded || sub.res.destroyed) {
      dropSseClient(sub);
      return;
    }

    sub.draining = false;
    sub.stalledSince = null;

    if (sub.pendingStateFrame) {
      const frame = sub.pendingStateFrame;
      sub.pendingStateFrame = undefined;
      if (!writeRawSse(sub, frame, 'state')) {
        return;
      }
    }
    if (sub.pendingScreen) {
      const pending = sub.pendingScreen;
      sub.pendingScreen = undefined;
      if (pending.kind === 'screen') {
        sub.lastScreenSurface = pending.meta.surfaceRef;
        sub.lastScreenHash = pending.meta.hash;
        sub.lastScreenRev = pending.meta.rev;
        sub.lastScreenLines = pending.meta.lines;
      } else {
        sub.lastScreenHash = undefined;
        sub.lastScreenLines = undefined;
      }
      if (!writeRawSse(sub, pending.frame, 'screen')) {
        return;
      }
    }
    if (sub.pendingPrismFrame) {
      const frame = sub.pendingPrismFrame;
      sub.pendingPrismFrame = undefined;
      if (!writeRawSse(sub, frame, 'prism')) {
        return;
      }
    }
    while (sub.pendingEvents.length > 0) {
      const frame = sub.pendingEvents.shift()!;
      if (!writeRawSse(sub, frame, 'event')) {
        return;
      }
    }
  }

  function writeRawSse(
    sub: SseClient,
    frame: string,
    kind: 'state' | 'screen' | 'prism' | 'event' | 'keepalive'
  ): boolean {
    if (!sseClients.has(sub.id)) return false;
    if (sub.res.writableEnded || sub.res.destroyed) {
      dropSseClient(sub);
      return false;
    }

    const now = Date.now();
    if (
      sub.res.writableLength > MAX_SSE_BUFFER_BYTES ||
      (sub.stalledSince !== null && now - sub.stalledSince > MAX_SSE_STALL_MS)
    ) {
      dropSseClient(sub);
      return false;
    }

    if (sub.draining) {
      if (kind === 'state') {
        sub.pendingStateFrame = frame;
      } else if (kind === 'prism') {
        sub.pendingPrismFrame = frame;
      } else if (kind === 'event') {
        if (sub.pendingEvents.length >= 16) sub.pendingEvents.shift();
        sub.pendingEvents.push(frame);
      }
      return false;
    }

    try {
      const ok = sub.res.write(frame);
      if (sub.res.writableLength > MAX_SSE_BUFFER_BYTES) {
        dropSseClient(sub);
        return false;
      }
      if (!ok) {
        sub.draining = true;
        sub.stalledSince = now;
        sub.res.once('drain', () => flushSseClient(sub));
      }
      return ok;
    } catch {
      dropSseClient(sub);
      return false;
    }
  }

  function pushStateToClients(snap: StateSnapshot, force: boolean): void {
    let serialized: string | null = null;
    for (const sub of Array.from(sseClients.values())) {
      if (force || sub.lastStateRevision !== snap.revision) {
        if (serialized === null) {
          serialized = formatSseFrame('state', snap);
          metrics.stateBroadcasts += 1;
        }
        sub.lastStateRevision = snap.revision;
        writeRawSse(sub, serialized, 'state');
      }
    }
  }

  function fetchStructuralSnapshot(
    force: boolean,
    awaitSidebars: boolean
  ): Promise<{ gen: number; rawSnap: StateSnapshot }> {
    if (!force && awaitSidebars && structuralFlight) {
      return structuralFlight;
    }
    const gen = ++structuralGen;
    const opts =
      force || !awaitSidebars
        ? {
            ...(force ? { force: true } : {}),
            ...(!awaitSidebars
              ? {
                  awaitSidebars: false,
                  onSidebarsHydrated: () => scheduleStateBroadcast(),
                }
              : {}),
          }
        : undefined;
    const flight = client
      .getState(opts)
      .then((rawSnap) => ({ gen, rawSnap }))
      .finally(() => {
        if (structuralFlight === flight) {
          structuralFlight = null;
        }
      });
    if (awaitSidebars) {
      structuralFlight = flight;
    }
    return flight;
  }

  async function refreshState(
    opts: { awaitProbes?: boolean; awaitSidebars?: boolean; force?: boolean } = {}
  ): Promise<StateSnapshot> {
    const awaitProbes = opts.awaitProbes !== false;
    const awaitSidebars = opts.awaitSidebars !== false;
    const { gen, rawSnap } = await fetchStructuralSnapshot(Boolean(opts.force), awaitSidebars);
    const snap = await enrichSnapshot(rawSnap, { awaitProbes, force: Boolean(opts.force) });
    if (gen >= latestCommittedGen) {
      latestCommittedGen = gen;
      cachedState = snap;
      cachedStateAt = Date.now();
      lastStateRefreshAt = cachedStateAt;
    }
    return snap;
  }

  function getFreshCachedState(): StateSnapshot | null {
    if (!cachedState) return null;
    if (Date.now() - cachedStateAt > STATE_CACHE_TTL_MS) return null;
    return cachedState;
  }

  async function broadcastState(force = false): Promise<void> {
    if (sseClients.size === 0 || shuttingDown) return;
    let snap: StateSnapshot;
    try {
      // Background SSE refreshes publish structural state promptly without blocking on cold probes
      snap = await refreshState({ awaitProbes: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const staleHealth = {
        ok: false,
        mockMode: config.mockMode,
        cmuxReachable: false,
        bridgeEpoch,
        errorCode: 'unknown' as const,
        error: message.slice(0, 240),
      };
      const prevWs = cachedState?.workspaces ?? [];
      const prevNotifs = cachedState?.notifications ?? [];
      const staleSince =
        cachedState?.staleSince ?? cachedState?.timestamp ?? new Date().toISOString();
      snap = {
        revision: computeStateRevision(staleHealth, prevWs, prevNotifs, {
          caffeinate: caffeinate.getState().active,
          badgeCount: cachedState?.badgeCount ?? 0,
          stale: true,
        }),
        bridgeEpoch,
        timestamp: new Date().toISOString(),
        staleSince,
        health: staleHealth,
        caffeinate: caffeinate.getState(),
        badgeCount: cachedState?.badgeCount ?? 0,
        workspaces: prevWs,
        notifications: prevNotifs,
      };
      cachedState = snap;
    }

    pushStateToClients(snap, force);
  }

  async function runBackgroundPushCheck(): Promise<void> {
    if (shuttingDown || bgPushCheckRunning || !pushManager.hasSubscriptions()) return;
    bgPushCheckRunning = true;
    lastBgPushPollAt = Date.now();
    try {
      await refreshState({ awaitProbes: false });
    } catch {
      // Transient cmux errors during background push check are non-fatal
    } finally {
      bgPushCheckRunning = false;
    }
  }

  function scheduleStateBroadcast(): void {
    if (shuttingDown || (sseClients.size === 0 && !pushManager.hasSubscriptions()) || stateDebounceTimer) {
      return;
    }
    const elapsed = Date.now() - lastStateRefreshAt;
    const delay = Math.max(120, MIN_STATE_REFRESH_MS - elapsed);
    stateDebounceTimer = setTimeout(() => {
      stateDebounceTimer = null;
      if (sseClients.size > 0) {
        void broadcastState();
      } else if (pushManager.hasSubscriptions()) {
        void runBackgroundPushCheck();
      }
    }, delay);
    stateDebounceTimer.unref?.();
  }

  function getScreenKey(workspace: string | undefined, surface: string, lines: number): string {
    return `${workspace ?? ''}|${surface}|${lines}`;
  }

  function getCachedBrief(rawScreen: ScreenSnapshot, workspace?: string): AgentBrief {
    const ws = cachedState?.workspaces.find(
      (w) =>
        (workspace && (w.ref === workspace || w.uuid === workspace)) ||
        w.surfaces.some((s) => s.ref === rawScreen.surfaceRef || s.uuid === rawScreen.surfaceRef)
    );
    const notifKey = cachedState
      ? `${cachedState.notifications.length}:${cachedState.notifications.filter((n) => !n.isRead).length}`
      : '0:0';
    const wsKey = ws ? `${ws.ref}:${ws.status}:${ws.unreadCount}` : '';
    const cacheKey = `${rawScreen.surfaceRef}|${rawScreen.hash}|${wsKey}|${notifKey}`;
    const hit = briefCache.get(cacheKey);
    if (hit) {
      metrics.briefCacheHits += 1;
      return hit;
    }
    metrics.briefComputations += 1;
    const brief = extractAgentBrief({
      text: rawScreen.text,
      workspace: ws,
      notifications: cachedState?.notifications,
    });
    if (briefCache.size >= MAX_BRIEF_CACHE_ENTRIES) {
      const oldest = briefCache.keys().next().value;
      if (oldest) briefCache.delete(oldest);
    }
    briefCache.set(cacheKey, brief);
    return brief;
  }

  function getSubscribersForKey(key: string): SseClient[] {
    const subs: SseClient[] = [];
    for (const sub of sseClients.values()) {
      if (!sub.surface) continue;
      if (getScreenKey(sub.workspace, sub.surface, sub.lines) === key) {
        subs.push(sub);
      }
    }
    return subs;
  }

  function getOrCreateWatcher(
    workspace: string | undefined,
    surface: string,
    lines: number
  ): ScreenKeyState {
    const key = getScreenKey(workspace, surface, lines);
    let st = screenStates.get(key);
    if (!st) {
      st = {
        key,
        workspace,
        surface,
        lines,
        timer: null,
        dirtyGen: 0,
        completedGen: 0,
        burstDelays: [],
        lastRev: 0,
        unchangedCount: 0,
        rateLimitLevel: 0,
        lastChangedAt: 0,
        nextPollAt: 0,
      };
      screenStates.set(key, st);
    }
    return st;
  }

  function clearWatcherTimer(st: ScreenKeyState): void {
    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
  }

  function pruneUnusedWatchers(): void {
    const activeKeys = new Set<string>();
    for (const sub of sseClients.values()) {
      if (sub.surface) {
        activeKeys.add(getScreenKey(sub.workspace, sub.surface, sub.lines));
      }
    }
    for (const [key, st] of screenStates) {
      if (!activeKeys.has(key) && !st.inFlight) {
        clearWatcherTimer(st);
        screenStates.delete(key);
      }
    }
  }

  function scheduleWatcherDeadline(st: ScreenKeyState, delayMs: number): void {
    if (shuttingDown) return;
    if (getSubscribersForKey(st.key).length === 0) {
      clearWatcherTimer(st);
      if (!st.inFlight) screenStates.delete(st.key);
      return;
    }
    const clamped = Math.max(0, delayMs);
    clearWatcherTimer(st);
    st.nextPollAt = Date.now() + clamped;
    st.timer = setTimeout(() => {
      st.timer = null;
      void pollSingleWatcher(st, 'background');
    }, clamped);
    st.timer.unref?.();
  }

  function deliverScreenErrorToSubscriber(
    sub: SseClient,
    surfaceRef: string,
    errFrame: string
  ): void {
    // Clear hash + line base on error so recovery always emits a full screen reset
    sub.lastScreenHash = undefined;
    sub.lastScreenLines = undefined;
    if (sub.draining) {
      sub.pendingScreen = { kind: 'error', frame: errFrame, surfaceRef };
      return;
    }
    sub.pendingScreen = undefined;
    writeRawSse(sub, errFrame, 'screen');
  }

  function executePrismDelivery(
    sub: SseClient,
    rawScreen: ScreenSnapshot,
    rev: number,
    force = false
  ): Promise<Record<string, unknown> | null> {
    if (shuttingDown || !sub.wantPrism || !sseClients.has(sub.id)) return Promise.resolve(null);
    if (!termprism.getStatus().available) return Promise.resolve(null);
    const targetPaneWidth = rawScreen.paneWidth ?? null;
    if (
      !force &&
      sub.lastPrismSurface === rawScreen.surfaceRef &&
      sub.lastPrismHash === rawScreen.hash &&
      sub.lastPrismPaneWidth === targetPaneWidth
    ) {
      return Promise.resolve(null);
    }

    const targetGen = sub.selectionGen;
    const targetSurface = rawScreen.surfaceRef;
    const targetHash = rawScreen.hash;

    return termprism
      .parseSurface(targetSurface, rawScreen.text, {
        hash: targetHash,
        paneWidth: targetPaneWidth,
      })
      .then((parsed) => {
        if (
          shuttingDown ||
          !sseClients.has(sub.id) ||
          !sub.wantPrism ||
          sub.selectionGen !== targetGen ||
          sub.surface !== targetSurface
        ) {
          return null;
        }
        const effectiveHash = parsed.hash || targetHash;
        const resolvedPaneWidth = parsed.stats.paneWidth ?? targetPaneWidth;
        const hasRenderedPrismForSurface = sub.lastPrismSurface === targetSurface;
        // Only drop stale frames once the client already has an initial Prism frame for this surface.
        // Never drop the very first frame for a newly opened surface just because a spinner/cursor ticked.
        if (hasRenderedPrismForSurface && sub.lastScreenHash && sub.lastScreenHash !== effectiveHash) {
          return null;
        }
        if (
          !force &&
          sub.lastPrismSurface === targetSurface &&
          sub.lastPrismHash === effectiveHash &&
          sub.lastPrismPaneWidth === resolvedPaneWidth
        ) {
          return null;
        }
        sub.lastPrismSurface = targetSurface;
        sub.lastPrismHash = effectiveHash;
        sub.lastPrismPaneWidth = resolvedPaneWidth;
        sub.lastPrismRev = rev;
        // If a newer screen hash already arrived while this initial parse ran, don't throttle the catch-up frame.
        sub.lastPrismSentAt =
          sub.lastScreenHash && sub.lastScreenHash !== effectiveHash ? 0 : Date.now();
        const payload: Record<string, unknown> = {
          surfaceRef: targetSurface,
          hash: effectiveHash,
          paneWidth: resolvedPaneWidth,
          rev,
          epoch: bridgeEpoch,
          selectionGen: targetGen,
          ...(parsed.irVersion !== undefined ? { irVersion: parsed.irVersion } : {}),
          blocks: parsed.blocks,
          ...(parsed.hud ? { hud: parsed.hud } : {}),
          stats: parsed.stats,
        };
        const frame = formatSseFrame('prism', payload);
        writeRawSse(sub, frame, 'prism');
        return payload;
      })
      .catch((err) => {
        if (
          shuttingDown ||
          !sseClients.has(sub.id) ||
          !sub.wantPrism ||
          sub.selectionGen !== targetGen ||
          sub.surface !== targetSurface
        ) {
          return null;
        }
        writeRawSse(
          sub,
          formatSseFrame('prism_error', {
            surfaceRef: targetSurface,
            hash: targetHash,
            rev,
            epoch: bridgeEpoch,
            selectionGen: targetGen,
            error: err instanceof Error ? err.message : String(err),
          }),
          'prism'
        );
        return null;
      });
  }

  function deliverPrismToSubscriber(
    sub: SseClient,
    rawScreen: ScreenSnapshot,
    rev: number,
    force = false
  ): Promise<Record<string, unknown> | null> | undefined {
    if (shuttingDown || !sub.wantPrism || !sseClients.has(sub.id)) return undefined;
    if (!termprism.getStatus().available) return undefined;
    const targetPaneWidth = rawScreen.paneWidth ?? null;
    if (
      !force &&
      sub.lastPrismSurface === rawScreen.surfaceRef &&
      sub.lastPrismHash === rawScreen.hash &&
      sub.lastPrismPaneWidth === targetPaneWidth
    ) {
      return undefined;
    }

    const sameSurfaceAndWidth =
      sub.lastPrismSurface === rawScreen.surfaceRef &&
      sub.lastPrismPaneWidth === targetPaneWidth;
    const elapsedSinceLast = Date.now() - sub.lastPrismSentAt;

    // Immediate delivery on first render, explicit force, surface switch, or geometry change
    if (force || !sameSurfaceAndWidth || elapsedSinceLast >= PRISM_STREAM_MIN_INTERVAL_MS) {
      clearSubscriberPrismTimer(sub);
      return executePrismDelivery(sub, rawScreen, rev, force);
    }

    // Rapid consecutive streaming updates on the same surface: coalesce onto a single trailing timer
    sub.pendingPrismInput = { rawScreen, rev, force };
    if (!sub.prismTimer) {
      const waitMs = Math.max(20, PRISM_STREAM_MIN_INTERVAL_MS - elapsedSinceLast);
      sub.prismTimer = setTimeout(() => {
        sub.prismTimer = null;
        const pending = sub.pendingPrismInput;
        sub.pendingPrismInput = undefined;
        if (pending) {
          void executePrismDelivery(sub, pending.rawScreen, pending.rev, pending.force);
        }
      }, waitMs);
      sub.prismTimer.unref?.();
    }
    return undefined;
  }

  function deliverScreenToSubscriber(
    sub: SseClient,
    readResult: ScreenReadResult,
    forceFull = false
  ): { screen: ScreenSnapshot; prismPromise?: Promise<Record<string, unknown> | null> } | undefined {
    const { rev, rawScreen, linesArr } = readResult;
    const pendingError = sub.pendingScreen?.kind === 'error';
    const effectiveSurface =
      sub.pendingScreen?.kind === 'screen' ? sub.pendingScreen.meta.surfaceRef : sub.lastScreenSurface;
    const effectiveHash =
      sub.pendingScreen?.kind === 'screen' ? sub.pendingScreen.meta.hash : sub.lastScreenHash;
    const effectiveRev =
      sub.pendingScreen?.kind === 'screen' ? sub.pendingScreen.meta.rev : sub.lastScreenRev;

    if (!forceFull && !pendingError && rev < effectiveRev) return undefined;
    if (
      !forceFull &&
      !pendingError &&
      effectiveSurface === rawScreen.surfaceRef &&
      effectiveHash === rawScreen.hash
    ) {
      const targetPaneWidth = rawScreen.paneWidth ?? null;
      if (
        sub.wantPrism &&
        (sub.lastPrismHash !== rawScreen.hash || sub.lastPrismPaneWidth !== targetPaneWidth)
      ) {
        deliverPrismToSubscriber(sub, rawScreen, rev, false);
      }
      return undefined;
    }

    const basePayload: ScreenSnapshot = {
      ...rawScreen,
      rev,
      epoch: bridgeEpoch,
      selectionGen: sub.selectionGen,
      ...(sub.wantBrief ? { brief: getCachedBrief(rawScreen, sub.workspace) } : {}),
    };

    // Under backpressure, always coalesce to a full reset frame (superseding any queued screen_error)
    if (sub.draining) {
      const fullFrame = formatSseFrame('screen', basePayload);
      sub.pendingScreen = {
        kind: 'screen',
        frame: fullFrame,
        meta: {
          surfaceRef: rawScreen.surfaceRef,
          hash: rawScreen.hash,
          rev,
          lines: linesArr,
        },
      };
      const prismPromise = sub.wantPrism
        ? deliverPrismToSubscriber(sub, rawScreen, rev, forceFull)
        : undefined;
      return { screen: basePayload, prismPromise };
    }

    const canDelta =
      !forceFull &&
      !pendingError &&
      sub.wantDelta &&
      !sub.wantBrief &&
      sub.lastScreenRev > 0 &&
      sub.lastScreenSurface === rawScreen.surfaceRef &&
      Array.isArray(sub.lastScreenLines);

    if (canDelta && sub.lastScreenLines) {
      const delta = computeScreenDelta(sub.lastScreenLines, linesArr, {
        epoch: bridgeEpoch,
        baseRev: sub.lastScreenRev,
        rev,
        snapshot: basePayload,
        selectionGen: sub.selectionGen,
      });
      if (delta) {
        const frame = formatSseFrame('screen_delta', delta);
        sub.lastScreenSurface = rawScreen.surfaceRef;
        sub.lastScreenHash = rawScreen.hash;
        sub.lastScreenRev = rev;
        sub.lastScreenLines = linesArr;
        metrics.screenDeltasSent += 1;
        metrics.screenBytesSent += Buffer.byteLength(frame, 'utf8');
        writeRawSse(sub, frame, 'screen');
        const prismPromise = sub.wantPrism
          ? deliverPrismToSubscriber(sub, rawScreen, rev, false)
          : undefined;
        return { screen: basePayload, prismPromise };
      }
    }

    const frame = formatSseFrame('screen', basePayload);
    sub.lastScreenSurface = rawScreen.surfaceRef;
    sub.lastScreenHash = rawScreen.hash;
    sub.lastScreenRev = rev;
    sub.lastScreenLines = linesArr;
    metrics.screenFullSent += 1;
    metrics.screenBytesSent += Buffer.byteLength(frame, 'utf8');
    writeRawSse(sub, frame, 'screen');
    const prismPromise = sub.wantPrism
      ? deliverPrismToSubscriber(sub, rawScreen, rev, forceFull)
      : undefined;
    return { screen: basePayload, prismPromise };
  }

  async function readScreenSingleFlight(
    workspace: string | undefined,
    surface: string,
    lines: number,
    opts?: { priority?: 'interactive' | 'background' }
  ): Promise<ScreenReadResult> {
    const st = getOrCreateWatcher(workspace, surface, lines);
    if (st.inFlight) return st.inFlight;

    const rev = nextScreenRev++;
    const readGen = st.dirtyGen;
    metrics.screenReads += 1;

    const promise = client
      .readScreen({
        workspace,
        surface,
        lines,
        scrollback: true,
        priority: opts?.priority ?? 'interactive',
      })
      .then((rawScreen) => {
        const linesArr = rawScreen.text.split('\n');
        const activityFlipped = recordSurfaceSample(rawScreen.surfaceRef, rawScreen.text);
        if (activityFlipped) {
          scheduleStateBroadcast();
        }
        if (rev > st.lastRev) {
          const prevPaneWidth = st.lastSnapshot?.paneWidth;
          const geometryChanged =
            rawScreen.paneWidth !== undefined && prevPaneWidth !== rawScreen.paneWidth;
          const changed = st.lastHash !== undefined && st.lastHash !== rawScreen.hash;
          if (geometryChanged) {
            termprism.setSurfaceGeometry(rawScreen.surfaceRef, rawScreen.paneWidth ?? null);
          }
          st.lastRev = rev;
          st.lastSnapshot = { ...rawScreen, rev, epoch: bridgeEpoch };
          st.lastLines = linesArr;
          if (st.rateLimitLevel > 0) {
            st.rateLimitLevel = Math.max(0, st.rateLimitLevel - 1);
          }
          if (st.lastHash === rawScreen.hash && !geometryChanged) {
            st.unchangedCount++;
          } else {
            st.lastHash = rawScreen.hash;
            st.unchangedCount = 0;
            if (changed) {
              st.lastChangedAt = Date.now();
              // Echo observed: cancel remaining post-write burst probes
              st.burstDelays = [];
            }
          }
          if (readGen > st.completedGen) {
            st.completedGen = readGen;
          }
        }
        return { rev, rawScreen, linesArr };
      })
      .finally(() => {
        if (st.inFlight === promise) {
          st.inFlight = undefined;
        }
        const subs = getSubscribersForKey(st.key);
        if (subs.length === 0) {
          clearWatcherTimer(st);
          screenStates.delete(st.key);
        } else if (!shuttingDown && st.dirtyGen > st.completedGen && !st.timer) {
          scheduleWatcherDeadline(st, 0);
        }
      });

    st.inFlight = promise;
    return promise;
  }

  async function pollSingleWatcher(
    st: ScreenKeyState,
    priority: 'interactive' | 'background'
  ): Promise<void> {
    if (shuttingDown) return;
    const subs = getSubscribersForKey(st.key);
    if (subs.length === 0) {
      clearWatcherTimer(st);
      if (!st.inFlight) screenStates.delete(st.key);
      return;
    }

    const prevHash = st.lastHash;
    try {
      const readResult = await readScreenSingleFlight(st.workspace, st.surface, st.lines, {
        priority,
      });
      const currentSubs = getSubscribersForKey(st.key);
      for (const sub of currentSubs) {
        deliverScreenToSubscriber(sub, readResult, false);
      }

      if (shuttingDown || currentSubs.length === 0) {
        pruneUnusedWatchers();
        return;
      }

      // If another mutation arrived while this read was in flight, immediately run trailing read
      if (st.dirtyGen > st.completedGen) {
        scheduleWatcherDeadline(st, 0);
        return;
      }

      // If hash stayed unchanged and a post-write follow-up burst is active, schedule next short follow-up
      if (prevHash === readResult.rawScreen.hash && st.burstDelays.length > 0) {
        const nextBurstMs = st.burstDelays.shift()!;
        scheduleWatcherDeadline(st, nextBurstMs);
        return;
      }

      st.burstDelays = [];
      const baseInterval =
        st.unchangedCount >= IDLE_POLLS_BEFORE_BACKOFF
          ? config.screenIdlePollMs
          : config.screenPollMs;
      const adaptiveInterval =
        st.rateLimitLevel > 0
          ? Math.min(config.screenIdlePollMs, Math.round(baseInterval * (1 + st.rateLimitLevel * 0.5)))
          : baseInterval;
      scheduleWatcherDeadline(st, adaptiveInterval);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errFrame = formatSseFrame('screen_error', {
        surfaceRef: st.surface,
        epoch: bridgeEpoch,
        error: message.slice(0, 240),
      });
      const currentSubs = getSubscribersForKey(st.key);
      for (const sub of currentSubs) {
        deliverScreenErrorToSubscriber(sub, st.surface, errFrame);
      }
      st.burstDelays = [];
      if (!shuttingDown && currentSubs.length > 0) {
        if (isRateLimitError(err)) {
          st.rateLimitLevel = Math.min(4, st.rateLimitLevel + 1);
          probeRateLimitPauseUntil = Date.now() + SURFACE_PROBE_RATE_LIMIT_PAUSE_MS;
          const retryMs = Math.min(
            2500,
            Math.round(SCREEN_RATE_LIMIT_RETRY_MS * Math.pow(1.5, st.rateLimitLevel - 1))
          );
          scheduleWatcherDeadline(st, retryMs);
        } else {
          scheduleWatcherDeadline(st, config.screenIdlePollMs);
        }
      }
    }
  }

  function triggerSurfacePoll(
    surface: string,
    opts?: { workspace?: string; burst?: boolean; priority?: 'interactive' | 'background' }
  ): void {
    if (shuttingDown) return;
    const priority = opts?.priority ?? 'interactive';
    const matched = new Set<ScreenKeyState>();
    for (const sub of sseClients.values()) {
      if (!sub.surface) continue;
      if (sub.surface === surface) {
        matched.add(getOrCreateWatcher(sub.workspace, sub.surface, sub.lines));
      }
    }
    for (const st of matched) {
      st.dirtyGen += 1;
      st.unchangedCount = 0;
      if (opts?.burst) {
        st.burstDelays = [...burstDelaysTemplate];
      }
      clearWatcherTimer(st);
      if (!st.inFlight) {
        void pollSingleWatcher(st, priority);
      }
      // If a read IS already in flight, pollSingleWatcher's dirtyGen check will run the trailing read immediately upon completion!
    }
  }

  function wakeMatchingWatchersForEvent(workspaceRef?: string, surfaceRef?: string): void {
    if (shuttingDown || sseClients.size === 0) return;
    const matched = new Set<ScreenKeyState>();
    for (const sub of sseClients.values()) {
      if (!sub.surface) continue;
      if (surfaceRef) {
        if (sub.surface === surfaceRef) {
          matched.add(getOrCreateWatcher(sub.workspace, sub.surface, sub.lines));
        }
      } else if (workspaceRef) {
        if (sub.workspace === workspaceRef) {
          matched.add(getOrCreateWatcher(sub.workspace, sub.surface, sub.lines));
        }
      } else {
        matched.add(getOrCreateWatcher(sub.workspace, sub.surface, sub.lines));
      }
    }
    for (const st of matched) {
      st.unchangedCount = 0;
      if (!st.inFlight) {
        scheduleWatcherDeadline(st, 25);
      }
    }
  }

  async function getPublicDirReal(): Promise<string> {
    if (!publicDirRealPromise) {
      publicDirRealPromise = fs.realpath(config.publicDir);
    }
    return publicDirRealPromise;
  }

  async function loadCachedStaticAsset(fullPathReal: string): Promise<CachedStaticAsset> {
    const stat = await fs.stat(fullPathReal);
    if (!stat.isFile()) {
      throw new Error('Not a file');
    }
    const existing = staticAssetCache.get(fullPathReal);
    if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
      metrics.staticCacheHits += 1;
      return existing;
    }

    const raw = await fs.readFile(fullPathReal);
    const ext = path.extname(fullPathReal).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    const etagBase = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);

    let gzip: Buffer | undefined;
    let br: Buffer | undefined;
    if (COMPRESSIBLE_EXTS.has(ext) && raw.length >= 256) {
      gzip = zlib.gzipSync(raw, { level: 6 });
      br = zlib.brotliCompressSync(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        },
      });
    }

    const entry: CachedStaticAsset = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      mime,
      etagBase,
      raw,
      gzip,
      br,
    };
    staticAssetCache.set(fullPathReal, entry);
    return entry;
  }

  async function serveStatic(
    req: http.IncomingMessage,
    urlPath: string,
    method: string,
    res: http.ServerResponse
  ): Promise<void> {
    const cleanPath = urlPath === '/' ? '/index.html' : urlPath;
    if (!STATIC_ALLOWLIST.has(cleanPath)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    try {
      const publicDirReal = await getPublicDirReal();
      const candidate = path.resolve(publicDirReal, `.${cleanPath}`);
      const fullPathReal = await fs.realpath(candidate);
      if (fullPathReal !== publicDirReal && !fullPathReal.startsWith(publicDirReal + path.sep)) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }

      const asset = await loadCachedStaticAsset(fullPathReal);
      const encoding = negotiateEncoding(req.headers['accept-encoding'], asset);
      const bodyBuf =
        encoding === 'br' && asset.br
          ? asset.br
          : encoding === 'gzip' && asset.gzip
            ? asset.gzip
            : asset.raw;

      const isNoStoreShell = cleanPath === '/index.html' || cleanPath === '/sw.js';
      const etag = `"${asset.etagBase}-${encoding}"`;
      const cacheControl = isNoStoreShell
        ? 'no-store, no-cache, must-revalidate'
        : cleanPath === '/app.js' || cleanPath === '/styles.css'
          ? 'no-cache'
          : 'public, max-age=300';

      const headers: Record<string, string> = {
        'Content-Type': asset.mime,
        'Cache-Control': cacheControl,
        Vary: 'Accept-Encoding',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      };
      if (!isNoStoreShell) {
        headers.ETag = etag;
      }
      if (encoding !== 'identity') {
        headers['Content-Encoding'] = encoding;
      }
      if (cleanPath === '/index.html') {
        headers['X-Frame-Options'] = 'DENY';
      }

      if (!isNoStoreShell && etagMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }

      headers['Content-Length'] = String(bodyBuf.length);
      if (method === 'HEAD') {
        res.writeHead(200, headers);
        res.end();
        return;
      }

      res.writeHead(200, headers);
      res.end(bodyBuf);
    } catch {
      sendJson(res, 404, { error: 'Not found' });
    }
  }

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';

    // Reject DNS-rebinding / unknown Host headers on all routes
    if (!isHostAllowed(req, config)) {
      sendJson(res, 403, { ok: false, error: 'Host header not allowed' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    // Static assets (PWA shell is public; APIs enforce auth)
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      await serveStatic(req, pathname, method, res);
      return;
    }

    // Auth endpoints
    if (pathname === '/api/auth/login' && method === 'POST') {
      if (!isOriginAllowed(req, false)) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked' });
        return;
      }

      const tsCheck = checkTailscaleAllowlist(req, config);
      if (!tsCheck.allowed) {
        sendJson(res, 403, {
          ok: false,
          code: 'forbidden_user',
          error: tsCheck.reason ?? 'Forbidden',
        });
        return;
      }

      if (!config.bridgeToken) {
        sendJson(res, 200, { ok: true, authRequired: false });
        return;
      }

      const peerKey = tsCheck.tailscaleUser || req.socket?.remoteAddress || 'local';
      if (sessions.isLoginRateLimited(peerKey)) {
        sendJson(res, 429, {
          ok: false,
          error: 'Too many failed sign-in attempts. Wait a few minutes and try again.',
        });
        return;
      }

      try {
        requireJsonContentType(req);
        const body = await readJsonBody(req);
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!token || !safeTokenEquals(token, config.bridgeToken)) {
          sessions.recordLoginFailure(peerKey);
          sendJson(res, 401, { ok: false, error: 'Invalid bridge token' });
          return;
        }
        sessions.clearLoginFailures(peerKey);
        const record = sessions.create(tsCheck.tailscaleUser);
        sendJson(
          res,
          200,
          { ok: true, authRequired: true },
          { 'Set-Cookie': buildSessionCookie(record.id, req, config) }
        );
      } catch (err) {
        const status = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : 'Bad request',
        });
      }
      return;
    }

    if (pathname === '/api/auth/pair/create' && method === 'POST') {
      if (!isDirectLocalRequest(req)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Pairing codes can only be created from local loopback',
        });
        return;
      }
      if (config.bridgeToken) {
        const authHeader = req.headers.authorization;
        const provided =
          typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
            ? authHeader.slice('Bearer '.length).trim()
            : '';
        if (!provided || !safeTokenEquals(provided, config.bridgeToken)) {
          sendJson(res, 401, { ok: false, error: 'Valid Bearer BRIDGE_TOKEN required' });
          return;
        }
      }
      const { code, expiresAt } = sessions.createPairingCode();
      sendJson(res, 200, {
        ok: true,
        code,
        expiresAt: new Date(expiresAt).toISOString(),
        ttlSeconds: Math.max(1, Math.round((expiresAt - Date.now()) / 1000)),
      });
      return;
    }

    if (pathname === '/api/auth/pair/redeem' && method === 'POST') {
      if (!isOriginAllowed(req, false)) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked' });
        return;
      }
      const tsCheck = checkTailscaleAllowlist(req, config);
      if (!tsCheck.allowed) {
        sendJson(res, 403, {
          ok: false,
          code: 'forbidden_user',
          error: tsCheck.reason ?? 'Forbidden',
        });
        return;
      }

      if (!config.bridgeToken) {
        sendJson(res, 200, { ok: true, authRequired: false });
        return;
      }

      const peerKey = tsCheck.tailscaleUser || req.socket?.remoteAddress || 'local';
      if (sessions.isLoginRateLimited(peerKey)) {
        sendJson(res, 429, {
          ok: false,
          error: 'Too many failed sign-in attempts. Wait a few minutes and try again.',
        });
        return;
      }

      try {
        requireJsonContentType(req);
        const body = await readJsonBody(req);
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!code || !sessions.consumePairingCode(code)) {
          sessions.recordLoginFailure(peerKey);
          sendJson(res, 401, {
            ok: false,
            code: 'pairing_invalid',
            error: 'Pairing code expired or already used. Scan a fresh QR code on your Mac.',
          });
          return;
        }
        sessions.clearLoginFailures(peerKey);
        const record = sessions.create(tsCheck.tailscaleUser);
        sendJson(
          res,
          200,
          { ok: true, authRequired: true },
          { 'Set-Cookie': buildSessionCookie(record.id, req, config) }
        );
      } catch (err) {
        const status = err instanceof HttpError ? err.statusCode : 400;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : 'Bad request',
        });
      }
      return;
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      if (!isOriginAllowed(req, false)) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked' });
        return;
      }
      const cookies = parseCookies(req.headers.cookie);
      const sessionId = cookies[AUTH_COOKIE_NAME];
      if (sessionId) {
        sessions.revoke(sessionId);
        for (const sub of Array.from(sseClients.values())) {
          if (sub.sessionId === sessionId) {
            dropSseClient(sub);
          }
        }
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie() });
      return;
    }

    // Health endpoint (reports auth requirement & reason code without leaking state)
    if (pathname === '/api/health' && method === 'GET') {
      let auth = checkAuth(req, config, sessions);
      if (!auth.authorized && isDirectLocalManagementBearer(req, config)) {
        auth = {
          authorized: true,
          identity: 'local-management',
          viaBearer: true,
        };
      }
      const forceHealth = url.searchParams.get('force') === '1';
      let health = undefined;
      if (auth.authorized) {
        const rawHealth = await client.getHealth({
          force: forceHealth,
          cached: !forceHealth,
        });
        health = { ...rawHealth, bridgeEpoch, bridgeVersion: BRIDGE_VERSION };
      }
      const extraHeaders =
        auth.authorized && auth.sessionId && auth.sessionRenewed
          ? { 'Set-Cookie': buildSessionCookie(auth.sessionId, req, config) }
          : undefined;
      sendJson(
        res,
        200,
        {
          ok: true,
          bridgeVersion: BRIDGE_VERSION,
          bridgeEpoch,
          authRequired: Boolean(config.bridgeToken) || config.allowedTailscaleUsers.length > 0,
          authenticated: auth.authorized,
          authCode: auth.code,
          tailscaleUser: auth.tailscaleUser,
          caffeinate: auth.authorized ? caffeinate.getState() : undefined,
          termprism: auth.authorized ? termprism.getStatus() : undefined,
          health,
        },
        extraHeaders
      );
      return;
    }

    // Enforce auth on all remaining /api/* routes (direct loopback management Bearer allowed on /api/caffeinate)
    let auth = checkAuth(req, config, sessions);
    if (
      !auth.authorized &&
      pathname === '/api/caffeinate' &&
      isDirectLocalManagementBearer(req, config)
    ) {
      auth = {
        authorized: true,
        identity: 'local-management',
        viaBearer: true,
      };
    }
    if (!auth.authorized) {
      sendJson(res, auth.statusCode ?? 401, {
        ok: false,
        code: auth.code,
        error: auth.reason ?? 'Unauthorized',
      });
      return;
    }

    // Enforce CSRF / Origin + Content-Type on all authenticated POST routes
    if (method === 'POST') {
      if (!isOriginAllowed(req, auth.viaBearer)) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked' });
        return;
      }
      try {
        requireJsonContentType(req);
      } catch (err) {
        const status = err instanceof HttpError ? err.statusCode : 415;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : 'Unsupported Media Type',
        });
        return;
      }
    }

    try {
      if (pathname === '/api/state' && method === 'GET') {
        const fast = url.searchParams.get('fast') === '1';
        const force = url.searchParams.get('force') === '1';
        const state = await refreshState({
          awaitProbes: !fast,
          awaitSidebars: !fast,
          force,
        });
        sendJson(res, 200, state);
        return;
      }

      if (pathname === '/api/events' && method === 'GET') {
        if (shuttingDown) {
          sendJson(res, 503, { ok: false, error: 'Bridge is shutting down' });
          return;
        }

        // Allow a reconnecting mobile tab to immediately evict its own dead/half-open prior stream
        // (strictly scoped to the same identity + sessionId so caps cannot be bypassed across clients).
        const rawTabId = asNonEmptyString(url.searchParams.get('tabId'));
        const tabId = rawTabId && rawTabId.length <= 64 ? rawTabId : undefined;
        const replaceClientId = asNonEmptyString(url.searchParams.get('replace'));
        const sameOwner = (existing: SseClient): boolean =>
          existing.identity === auth.identity &&
          (!existing.sessionId || existing.sessionId === auth.sessionId);

        if (replaceClientId) {
          const prev = sseClientsByToken.get(replaceClientId);
          if (prev && sameOwner(prev)) {
            dropSseClient(prev);
          }
        }
        if (tabId) {
          for (const existing of Array.from(sseClients.values())) {
            if (existing.tabId === tabId && sameOwner(existing)) {
              dropSseClient(existing);
            }
          }
        }

        // Reserve SSE slot BEFORE awaiting initial state so concurrent opens cannot bypass caps
        let identityCount = pendingSseByIdentity.get(auth.identity) ?? 0;
        for (const existing of sseClients.values()) {
          if (existing.identity === auth.identity) identityCount++;
        }
        if (sseClients.size + pendingSseTotal >= config.maxSseClients) {
          sendJson(res, 429, { ok: false, error: 'Too many active event streams' });
          return;
        }
        if (identityCount >= config.maxSsePerIdentity) {
          sendJson(res, 429, { ok: false, error: 'Too many active event streams for this client' });
          return;
        }

        pendingSseTotal++;
        pendingSseByIdentity.set(auth.identity, (pendingSseByIdentity.get(auth.identity) ?? 0) + 1);
        const releasePending = () => {
          pendingSseTotal = Math.max(0, pendingSseTotal - 1);
          const next = (pendingSseByIdentity.get(auth.identity) ?? 1) - 1;
          if (next <= 0) pendingSseByIdentity.delete(auth.identity);
          else pendingSseByIdentity.set(auth.identity, next);
        };

        const surface = asNonEmptyString(url.searchParams.get('surface'));
        const workspace = asNonEmptyString(url.searchParams.get('workspace'));
        if (workspace) {
          markWorkspaceSeen(workspace);
        }
        const linesRaw = Number.parseInt(url.searchParams.get('lines') ?? '200', 10);
        const lines = Number.isFinite(linesRaw) ? Math.max(20, Math.min(linesRaw, 1500)) : 200;
        const selectionGenRaw = Number.parseInt(url.searchParams.get('selectionGen') ?? '0', 10);
        const selectionGen = Number.isFinite(selectionGenRaw) && selectionGenRaw >= 0 ? selectionGenRaw : 0;
        const wantBrief = url.searchParams.get('brief') !== '0';
        const wantDelta = url.searchParams.get('delta') === '1';
        const wantCmuxEvents = url.searchParams.get('events') !== '0';
        const wantPrism = url.searchParams.get('prism') === '1';

        let initialState: StateSnapshot;
        try {
          // Never block initial SSE first-paint behind slow cold-surface probes or sidebar CLI spawns
          initialState =
            getFreshCachedState() ??
            (await refreshState({ awaitProbes: false, awaitSidebars: false }));
        } catch (err) {
          releasePending();
          sendJson(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : 'Failed to load cmux state',
          });
          return;
        }

        // Revalidate session and shutdown status after await before committing HTTP 200
        if (shuttingDown) {
          releasePending();
          sendJson(res, 503, { ok: false, error: 'Bridge is shutting down' });
          return;
        }
        if (auth.sessionId && !sessions.get(auth.sessionId)) {
          releasePending();
          sendJson(res, 401, {
            ok: false,
            code: 'session_expired',
            error: 'Session was revoked or expired.',
          });
          return;
        }
        if (req.destroyed || res.writableEnded) {
          releasePending();
          return;
        }

        req.socket?.setNoDelay?.(true);
        req.socket?.setKeepAlive?.(true, 10_000);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        const id = nextClientId++;
        const clientId = `sse_${crypto.randomBytes(12).toString('hex')}`;
        const sub: SseClient = {
          id,
          clientId,
          tabId,
          res,
          identity: auth.identity,
          sessionId: auth.sessionId,
          workspace,
          surface,
          lines,
          selectionGen,
          wantBrief,
          wantDelta,
          wantCmuxEvents,
          wantPrism,
          lastStateRevision: initialState.revision,
          lastScreenRev: 0,
          lastPrismSentAt: 0,
          draining: false,
          stalledSince: null,
          pendingEvents: [],
        };
        sseClients.set(id, sub);
        sseClientsByToken.set(clientId, sub);
        releasePending();

        const cleanup = () => {
          clearSubscriberPrismTimer(sub);
          sseClients.delete(id);
          sseClientsByToken.delete(clientId);
          pruneUnusedWatchers();
        };
        req.on('close', cleanup);
        res.on('close', cleanup);

        // Emit ready metadata so modern clients can use persistent POST /api/events/select + epoch tracking
        writeRawSse(
          sub,
          formatSseFrame('ready', {
            clientId,
            bridgeVersion: BRIDGE_VERSION,
            bridgeEpoch,
            heartbeatMs: 15_000,
            authRequired: Boolean(config.bridgeToken) || config.allowedTailscaleUsers.length > 0,
            caffeinate: caffeinate.getState(),
            termprism: termprism.getStatus(),
            delta: wantDelta,
            prism: wantPrism,
            selectionGen,
          }),
          'event'
        );
        writeRawSse(sub, formatSseFrame('state', initialState), 'state');

        if (surface) {
          markInteractiveSelectActivity();
          const st = getOrCreateWatcher(workspace, surface, lines);
          st.unchangedCount = 0;
          const targetGen = selectionGen;
          const matchesInitialTarget = () =>
            sseClients.has(id) &&
            sub.selectionGen === targetGen &&
            sub.surface === surface &&
            sub.workspace === workspace &&
            sub.lines === lines;
          try {
            const readResult = await readScreenSingleFlight(workspace, surface, lines, {
              priority: 'interactive',
            });
            if (matchesInitialTarget()) {
              deliverScreenToSubscriber(sub, readResult, true);
              scheduleWatcherDeadline(st, config.screenPollMs);
            }
          } catch (err) {
            if (matchesInitialTarget()) {
              deliverScreenErrorToSubscriber(
                sub,
                surface,
                formatSseFrame('screen_error', {
                  surfaceRef: surface,
                  epoch: bridgeEpoch,
                  selectionGen: targetGen,
                  error: err instanceof Error ? err.message : String(err),
                })
              );
              const retryMs = isRateLimitError(err)
                ? SCREEN_RATE_LIMIT_RETRY_MS
                : config.screenIdlePollMs;
              scheduleWatcherDeadline(st, retryMs);
            }
          }
        }
        return;
      }

      if (pathname === '/api/events/select' && method === 'POST') {
        const body = await readJsonBody(req);
        const clientId = asNonEmptyString(body.clientId);
        if (!clientId) {
          sendJson(res, 400, { ok: false, error: 'Missing required field: clientId' });
          return;
        }
        const sub = sseClientsByToken.get(clientId);
        if (
          !sub ||
          sub.identity !== auth.identity ||
          (sub.sessionId && sub.sessionId !== auth.sessionId)
        ) {
          sendJson(res, 404, { ok: false, error: 'Active event stream not found' });
          return;
        }

        // Fast-path SSE socket liveness ping (used by iOS PWA quick-resume verification)
        if (body.ping === true) {
          writeRawSse(sub, formatSseFrame('ping', { ts: Date.now() }), 'keepalive');
          sendJson(res, 200, { ok: true, bridgeEpoch, pinged: true });
          return;
        }

        const nextSurface = asNonEmptyString(body.surface);
        const nextWorkspace = asNonEmptyString(body.workspace);
        const linesRaw =
          typeof body.lines === 'number'
            ? body.lines
            : Number.parseInt(String(body.lines ?? sub.lines), 10);
        const nextLines = Number.isFinite(linesRaw)
          ? Math.max(20, Math.min(linesRaw, 1500))
          : sub.lines;
        const nextPrism = typeof body.prism === 'boolean' ? body.prism : sub.wantPrism;
        const sameTarget =
          sub.surface === nextSurface &&
          sub.workspace === nextWorkspace &&
          sub.lines === nextLines;
        const explicitGen =
          typeof body.selectionGen === 'number' && Number.isFinite(body.selectionGen)
            ? Math.max(0, Math.floor(body.selectionGen))
            : null;
        if (
          explicitGen !== null &&
          (explicitGen < sub.selectionGen ||
            (explicitGen === sub.selectionGen && !sameTarget))
        ) {
          sendJson(res, 200, {
            ok: true,
            ignored: true,
            bridgeEpoch,
            selectionGen: sub.selectionGen,
          });
          return;
        }
        const nextGen = explicitGen !== null ? explicitGen : sub.selectionGen + 1;

        // Fast path: toggling Prism on the already-watched surface without re-reading cmux screen
        if (sameTarget && typeof body.prism === 'boolean' && nextPrism !== sub.wantPrism) {
          sub.wantPrism = nextPrism;
          sub.selectionGen = nextGen;
          let inlinePrism: Record<string, unknown> | undefined;
          if (!nextPrism) {
            clearSubscriberPrismTimer(sub);
            sub.pendingPrismFrame = undefined;
          } else if (nextSurface) {
            const st = screenStates.get(getScreenKey(nextWorkspace, nextSurface, nextLines));
            if (st?.lastSnapshot) {
              const prismPromise = deliverPrismToSubscriber(sub, st.lastSnapshot, st.lastRev, true);
              if (prismPromise) {
                let timer: NodeJS.Timeout | null = null;
                try {
                  const result = await Promise.race([
                    prismPromise,
                    new Promise<null>((resolve) => {
                      timer = setTimeout(() => resolve(null), SELECT_INLINE_PRISM_WAIT_MS);
                      timer.unref?.();
                    }),
                  ]);
                  if (result && sub.selectionGen === nextGen && sub.surface === nextSurface) {
                    inlinePrism = result;
                  }
                } finally {
                  if (timer) clearTimeout(timer);
                }
              }
            }
          }
          sendJson(res, 200, {
            ok: true,
            bridgeEpoch,
            selectionGen: nextGen,
            prism: sub.wantPrism,
            ...(inlinePrism ? { prismFrame: inlinePrism } : {}),
          });
          return;
        }

        sub.workspace = nextWorkspace;
        sub.surface = nextSurface;
        sub.lines = nextLines;
        sub.wantPrism = nextPrism;
        if (nextWorkspace) {
          markWorkspaceSeen(nextWorkspace);
        }
        sub.selectionGen = nextGen;
        sub.lastScreenSurface = undefined;
        sub.lastScreenHash = undefined;
        sub.lastScreenRev = 0;
        sub.lastScreenLines = undefined;
        clearSubscriberPrismTimer(sub);
        sub.lastPrismSurface = undefined;
        sub.lastPrismHash = undefined;
        sub.lastPrismPaneWidth = undefined;
        sub.lastPrismRev = undefined;
        sub.lastPrismSentAt = 0;
        sub.pendingScreen = undefined;
        sub.pendingPrismFrame = undefined;
        metrics.selectSwitches += 1;

        pruneUnusedWatchers();

        let inlineScreen: ScreenSnapshot | undefined;
        let inlinePrism: Record<string, unknown> | undefined;
        let inlineScreenError: string | undefined;

        if (nextSurface) {
          markInteractiveSelectActivity();
          const st = getOrCreateWatcher(nextWorkspace, nextSurface, nextLines);
          st.unchangedCount = 0;
          const targetGen = nextGen;
          const matchesTarget = () =>
            sseClients.has(sub.id) &&
            sub.selectionGen === targetGen &&
            sub.surface === nextSurface &&
            sub.workspace === nextWorkspace &&
            sub.lines === nextLines;
          const deliveryTask = readScreenSingleFlight(nextWorkspace, nextSurface, nextLines, {
            priority: 'interactive',
          })
            .then((readResult) => {
              if (!matchesTarget()) return null;
              const delivered = deliverScreenToSubscriber(sub, readResult, true);
              scheduleWatcherDeadline(st, config.screenPollMs);
              return delivered ? { ok: true as const, ...delivered } : null;
            })
            .catch((err) => {
              if (!matchesTarget()) return null;
              const message = err instanceof Error ? err.message : String(err);
              deliverScreenErrorToSubscriber(
                sub,
                nextSurface,
                formatSseFrame('screen_error', {
                  surfaceRef: nextSurface,
                  epoch: bridgeEpoch,
                  selectionGen: targetGen,
                  error: message,
                })
              );
              const retryMs = isRateLimitError(err)
                ? SCREEN_RATE_LIMIT_RETRY_MS
                : config.screenIdlePollMs;
              scheduleWatcherDeadline(st, retryMs);
              return { ok: false as const, error: message };
            });

          // Race initial screen capture inline so the client can render immediately from the POST
          // response even if the long-lived SSE pipe is half-open/stalled over a flaky relay.
          let screenTimer: NodeJS.Timeout | null = null;
          try {
            const outcome = await Promise.race([
              deliveryTask,
              new Promise<null>((resolve) => {
                screenTimer = setTimeout(() => resolve(null), SELECT_INLINE_SCREEN_WAIT_MS);
                screenTimer.unref?.();
              }),
            ]);
            if (outcome && matchesTarget()) {
              if (outcome.ok) {
                inlineScreen = outcome.screen;
                if (outcome.prismPromise) {
                  let prismTimer: NodeJS.Timeout | null = null;
                  try {
                    const parsed = await Promise.race([
                      outcome.prismPromise,
                      new Promise<null>((resolve) => {
                        prismTimer = setTimeout(() => resolve(null), SELECT_INLINE_PRISM_WAIT_MS);
                        prismTimer.unref?.();
                      }),
                    ]);
                    if (parsed && matchesTarget()) {
                      inlinePrism = parsed;
                    }
                  } finally {
                    if (prismTimer) clearTimeout(prismTimer);
                  }
                }
              } else {
                inlineScreenError = outcome.error;
              }
            }
          } finally {
            if (screenTimer) clearTimeout(screenTimer);
          }
        }

        sendJson(res, 200, {
          ok: true,
          bridgeEpoch,
          selectionGen: nextGen,
          ...(inlineScreen ? { screen: inlineScreen } : {}),
          ...(inlinePrism ? { prismFrame: inlinePrism } : {}),
          ...(inlineScreenError ? { screenError: inlineScreenError } : {}),
        });
        return;
      }

      if (pathname === '/api/screen' && method === 'GET') {
        const surface = asNonEmptyString(url.searchParams.get('surface'));
        const workspace = asNonEmptyString(url.searchParams.get('workspace'));
        if (!surface) {
          sendJson(res, 400, { ok: false, error: 'Missing required query param: surface' });
          return;
        }
        if (workspace) {
          markWorkspaceSeen(workspace);
        }
        const linesRaw = Number.parseInt(url.searchParams.get('lines') ?? '200', 10);
        const lines = Number.isFinite(linesRaw) ? Math.max(20, Math.min(linesRaw, 1500)) : 200;
        const wantBrief = url.searchParams.get('brief') !== '0';
        const { rev, rawScreen } = await readScreenSingleFlight(workspace, surface, lines, {
          priority: 'interactive',
        });
        const responseScreen: ScreenSnapshot = {
          ...rawScreen,
          rev,
          epoch: bridgeEpoch,
          ...(wantBrief ? { brief: getCachedBrief(rawScreen, workspace) } : {}),
        };
        sendJson(res, 200, responseScreen);
        return;
      }

      if (pathname === '/api/termprism/status' && method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          ...termprism.getStatus(),
        });
        return;
      }

      if (pathname === '/api/termprism/setup' && method === 'POST') {
        try {
          const status = await termprism.ensureInstalled();
          sendJson(res, 200, {
            ok: true,
            ...status,
          });
        } catch (err) {
          sendJson(res, 502, {
            ok: false,
            error: err instanceof Error ? err.message : 'Failed to download TermPrism assets',
            ...termprism.getStatus(),
          });
        }
        return;
      }

      if (pathname === '/api/termprism/parse' && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.text !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Missing required string field: text' });
          return;
        }
        const status = termprism.getStatus();
        if (!status.available) {
          sendJson(res, 503, {
            ok: false,
            code: 'termprism_unavailable',
            error: 'TermPrism assets are not installed yet.',
            status,
          });
          return;
        }
        const surface = asNonEmptyString(body.surface) ?? '_adhoc';
        const hash = asNonEmptyString(body.hash);
        const paneWidth =
          typeof body.paneWidth === 'number' && Number.isFinite(body.paneWidth)
            ? body.paneWidth
            : body.paneWidth === null
              ? null
              : undefined;
        const parsed = await termprism.parseSurface(surface, body.text, {
          hash,
          ...(paneWidth !== undefined ? { paneWidth } : {}),
        });
        sendJson(res, 200, {
          ok: true,
          ...parsed,
        });
        return;
      }

      if (pathname === '/api/diff' && method === 'GET') {
        const workspaceRef = asNonEmptyString(url.searchParams.get('workspace'));
        if (!workspaceRef) {
          sendJson(res, 400, { ok: false, error: 'Missing required query param: workspace' });
          return;
        }
        const fresh = url.searchParams.get('fresh') === '1';
        const state = getFreshCachedState() ?? (await refreshState({ awaitProbes: false }));
        const ws = state.workspaces.find((w) => w.ref === workspaceRef || w.uuid === workspaceRef);
        if (!ws) {
          sendJson(res, 404, { ok: false, error: `Workspace not found: ${workspaceRef}` });
          return;
        }
        if (config.mockMode) {
          sendJson(res, 200, {
            cwd: ws.sidebar.cwd ?? '/mock/workspace',
            isGitRepo: true,
            branch: ws.sidebar.gitBranch ?? 'main',
            diffState: 'dirty',
            statusShort: ' M src/auth/session.ts\n M src/auth/middleware.ts',
            diff: [
              '# Unstaged changes',
              'diff --git a/src/auth/session.ts b/src/auth/session.ts',
              '@@ -12,4 +12,6 @@ export function createSession() {',
              '-  return rawToken;',
              '+  const id = crypto.randomBytes(32).toString("base64url");',
              '+  return store.save(id);',
              ' }',
            ].join('\n'),
            truncated: false,
          });
          return;
        }
        const diff = await getGitDiff(ws.sidebar.cwd ?? '', { fresh });
        sendJson(res, 200, diff);
        return;
      }

      if (pathname === '/api/fs/dirs' && method === 'GET') {
        const q = url.searchParams.get('q');
        const state = getFreshCachedState();
        const result = await listDirectorySuggestions(q, {
          mockMode: config.mockMode,
          workspaces: state?.workspaces ?? [],
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/send' && method === 'POST') {
        const body = await readJsonBody(req);
        const surface = asNonEmptyString(body.surface);
        const workspace = asNonEmptyString(body.workspace);
        const text = typeof body.text === 'string' ? body.text : '';
        if (!surface) {
          sendJson(res, 400, { ok: false, error: 'Missing required field: surface' });
          return;
        }
        if (!text) {
          sendJson(res, 400, { ok: false, error: 'Missing required field: text' });
          return;
        }
        const mode = body.mode === 'send' ? 'send' : 'paste';
        const submit = body.submit !== false;
        const force = body.force === true;
        await client.sendText({ workspace, surface, text, mode, submit, force });
        if (workspace) markWorkspaceSeen(workspace);
        // Targeted post-mutation poll + short echo follow-up burst on ONLY the mutated surface
        triggerSurfacePoll(surface, { workspace, burst: true, priority: 'interactive' });
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/key' && method === 'POST') {
        const body = await readJsonBody(req);
        const surface = asNonEmptyString(body.surface);
        const workspace = asNonEmptyString(body.workspace);
        const key = asNonEmptyString(body.key);
        if (!surface || !key) {
          sendJson(res, 400, { ok: false, error: 'Missing required fields: surface, key' });
          return;
        }
        const force = body.force !== false;
        await client.sendKey({ workspace, surface, key, force });
        if (workspace) markWorkspaceSeen(workspace);
        // Targeted post-mutation poll + short echo follow-up burst on ONLY the mutated surface
        triggerSurfacePoll(surface, { workspace, burst: true, priority: 'interactive' });
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/workspaces' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await client.newWorkspace({
          name: asNonEmptyString(body.name),
          cwd: asNonEmptyString(body.cwd),
          command: asNonEmptyString(body.command),
        });
        scheduleStateBroadcast();
        sendJson(res, 201, { ok: true, ...result });
        return;
      }

      if (pathname === '/api/workspaces/select' && method === 'POST') {
        const body = await readJsonBody(req);
        const workspace = asNonEmptyString(body.workspace);
        if (!workspace) {
          sendJson(res, 400, { ok: false, error: 'Missing required field: workspace' });
          return;
        }
        await client.selectWorkspace(workspace);
        markWorkspaceSeen(workspace);
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/surfaces/close' && method === 'POST') {
        const body = await readJsonBody(req);
        const surface = asNonEmptyString(body.surface);
        const workspace = asNonEmptyString(body.workspace);
        if (!surface) {
          sendJson(res, 400, { ok: false, error: 'Missing required field: surface' });
          return;
        }
        await client.closeSurface({ workspace, surface });
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/notifications/read' && method === 'POST') {
        const body = await readJsonBody(req);
        const wsRef = asNonEmptyString(body.workspace);
        const notifId = asNonEmptyString(body.id);
        const markAll = body.all === true;
        const canonicalWsRef = wsRef ? resolveCanonicalWorkspaceRef(wsRef) : undefined;
        const cachedWs = canonicalWsRef
          ? cachedState?.workspaces.find((w) => w.ref === canonicalWsRef)
          : undefined;
        const shouldCallCmux =
          markAll ||
          Boolean(notifId) ||
          !wsRef ||
          !cachedWs ||
          cachedWs.unreadCount > 0;

        if (shouldCallCmux) {
          await client.markNotificationRead({
            id: notifId,
            workspace: wsRef,
            all: markAll,
          });
        }
        if (markAll) {
          if (justFinishedWorkspaces.size > 0) {
            justFinishedWorkspaces.clear();
            syncCachedStateAfterSeenChange();
          }
        } else if (wsRef) {
          markWorkspaceSeen(wsRef);
        }
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/push/config' && method === 'GET') {
        const info = await pushManager.getPublicConfig();
        sendJson(res, 200, { ok: true, ...info });
        return;
      }

      if (pathname === '/api/push/subscribe' && method === 'POST') {
        const body = await readJsonBody(req);
        const rawSub = body.subscription ?? body;
        let result: { endpoint: string; subscriptionCount: number };
        try {
          result = await pushManager.subscribe(rawSub, {
            identity: auth.identity,
            userAgent:
              typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
          });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid push subscription',
          });
          return;
        }
        if (!pushSeeded && cachedState?.health.cmuxReachable) {
          for (const ws of cachedState.workspaces) {
            prevWorkspacePushStatus.set(ws.ref, {
              status: ws.status,
              unreadCount: ws.unreadCount,
            });
          }
          pushSeeded = true;
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname === '/api/push/unsubscribe' && method === 'POST') {
        const body = await readJsonBody(req);
        const endpoint = asNonEmptyString(body.endpoint);
        if (!endpoint) {
          sendJson(res, 400, { ok: false, error: 'Missing required field: endpoint' });
          return;
        }
        const result = await pushManager.unsubscribe(endpoint);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname === '/api/push/test' && method === 'POST') {
        const body = await readJsonBody(req);
        const endpoint = asNonEmptyString(body.endpoint);
        const badge = Math.max(0, cachedState?.badgeCount ?? 0);
        const payload: PushPayload = {
          title: 'Relay alerts active',
          body: 'You’ll be notified when agents finish or need input.',
          badge: badge > 0 ? badge : 1,
          tag: 'relay-test',
          urgency: 'normal',
        };
        const result = endpoint
          ? await pushManager.sendToEndpoint(endpoint, payload)
          : await pushManager.sendToAll(payload);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname === '/api/caffeinate' && method === 'GET') {
        sendJson(res, 200, { ok: true, ...caffeinate.getState() });
        return;
      }

      if (pathname === '/api/caffeinate' && method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'Missing required boolean field: enabled' });
          return;
        }
        const next = caffeinate.setEnabled(body.enabled);
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true, ...next });
        return;
      }

      if (pathname === '/api/notifications/dismiss' && method === 'POST') {
        const body = await readJsonBody(req);
        await client.dismissNotification({
          id: asNonEmptyString(body.id),
          allRead: body.allRead === true,
        });
        scheduleStateBroadcast();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof AmbiguousMutationError) {
        sendJson(res, 504, {
          ok: false,
          outcomeUnknown: true,
          error: err.message,
        });
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { ok: false, error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: message });
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  return {
    server,
    sessions,
    bridgeEpoch,
    getMetrics(): BridgeMetrics {
      return {
        bridgeEpoch,
        sseClients: sseClients.size,
        screenWatchers: screenStates.size,
        ...metrics,
        clientMetrics: client.getMetrics?.(),
      };
    },
    handleRequest,
    async start(startOptions?: { socketPath?: string }) {
      // Bind listener FIRST before starting background event streams or timers
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        const onListening = () => {
          server.off('error', reject);
          resolve();
        };
        if (startOptions?.socketPath) {
          server.listen(startOptions.socketPath, onListening);
        } else {
          server.listen(config.port, config.host, onListening);
        }
      });

      await pushManager.init();

      stopEventStream = client.startEventStream((event) => {
        // Lazily serialize cmux event frames ONLY if at least one client opted into them
        let frame: string | null = null;
        for (const sub of Array.from(sseClients.values())) {
          if (sub.wantCmuxEvents) {
            if (frame === null) frame = formatSseFrame('cmux', event);
            writeRawSse(sub, frame, 'event');
          }
        }
        // Scoped wake: only accelerate screen watchers matching the event's workspace/surface
        wakeMatchingWatchersForEvent(event.workspaceRef, event.surfaceRef);
        scheduleStateBroadcast();
      });

      statePollTimer = setInterval(() => {
        if (sseClients.size > 0) {
          void broadcastState();
        } else if (
          pushManager.hasSubscriptions() &&
          Date.now() - lastBgPushPollAt >= pushBgPollMs
        ) {
          void runBackgroundPushCheck();
        }
      }, config.statePollMs);
      statePollTimer.unref?.();

      if (pushManager.hasSubscriptions()) {
        void runBackgroundPushCheck();
      }

      keepAliveTimer = setInterval(() => {
        sessions.prune();
        const pingFrame = formatSseFrame('ping', { ts: Date.now() });
        for (const sub of Array.from(sseClients.values())) {
          writeRawSse(sub, pingFrame, 'keepalive');
        }
      }, 15_000);
      keepAliveTimer.unref?.();

      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : config.port;
      return { host: config.host, port, socketPath: startOptions?.socketPath };
    },

    async stop() {
      if (stopPromise) return stopPromise;
      shuttingDown = true;

      stopPromise = (async () => {
        if (stateDebounceTimer) {
          clearTimeout(stateDebounceTimer);
          stateDebounceTimer = null;
        }
        if (statePollTimer) {
          clearInterval(statePollTimer);
          statePollTimer = null;
        }
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
        for (const st of screenStates.values()) {
          clearWatcherTimer(st);
        }
        screenStates.clear();

        stopEventStream?.();
        stopEventStream = null;
        caffeinate.stop();

        for (const sub of Array.from(sseClients.values())) {
          dropSseClient(sub);
        }
        sseClients.clear();
        sseClientsByToken.clear();
        await sessions.flush();
        sessions.clear();

        sharedProcessLimiter.cancelPending('Bridge shutting down');
        await Promise.allSettled([
          client.dispose?.(),
          disposeGitProcesses(),
          termprism.dispose(),
        ]);

        if (server.listening) {
          await new Promise<void>((resolve) => {
            const deadline = setTimeout(() => {
              server.closeAllConnections?.();
              resolve();
            }, SHUTDOWN_DEADLINE_MS);
            deadline.unref();

            server.close(() => {
              clearTimeout(deadline);
              resolve();
            });
            server.closeIdleConnections?.();
          });
        }
      })();

      return stopPromise;
    },
  };
}
