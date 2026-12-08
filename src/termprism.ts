import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  DEFAULT_TERMPRISM_DIR,
  TERMPRISM_MODELS,
  downloadTermPrismAssets,
  normalizeTermPrismModel,
} from '../scripts/setup-termprism.mjs';
import type {
  TermPrismAnsiStyle,
  TermPrismBgKind,
  TermPrismBlock,
  TermPrismChecklistItemMeta,
  TermPrismDividerMeta,
  TermPrismHudSummary,
  TermPrismListItemMeta,
  TermPrismModelId,
  TermPrismParseResult,
  TermPrismStatus,
  TermPrismToolCallMeta,
} from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(REPO_ROOT, 'vendor', 'termprism');
const RUNTIME_PATH = path.join(VENDOR_DIR, 'termprism_runtime.mjs');
const TOKENIZER_PATH = path.join(VENDOR_DIR, 'tokenizer.json');
const WORKER_SCRIPT_URL = new URL('./termprism-worker.mjs', import.meta.url);

const ORT_REQUIRED_FILES = [
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
] as const;

const MAX_SURFACES = 8;
const MAX_RESULT_CACHE = 24;
const MAX_INPUT_CHARS = 160_000;
const RUNTIME_VERSION_FALLBACK = '6.0.0';
const WORKER_COLD_TIMEOUT_MS = 15_000;
const WORKER_WARM_TIMEOUT_MS = 10_000;
const WORKER_DISPOSE_GRACE_MS = 600;

type AssetSource = 'env' | 'cache' | 'bundle' | 'dev-sibling';

interface ResolvedAssets {
  dir: string;
  source: AssetSource;
  modelFile: string;
  modelPath: string;
  ortMjsPath: string;
  wasmMjsPath: string;
  wasmBinaryPath: string;
}

interface RawTermPrismOutput {
  irVersion?: number;
  blocks: Array<Record<string, unknown>>;
  transcriptBlocks?: Array<Record<string, unknown>>;
  hudBlocks?: Array<Record<string, unknown>>;
  hud?: Record<string, unknown> | null;
  timingMs?: number;
  inferMs?: number;
  tokenCount?: number;
  windowCount?: number;
  cachedWindows?: number;
  inferredWindows?: number;
}

interface ParseWaiter {
  resolve: (result: TermPrismParseResult) => void;
  reject: (err: Error) => void;
}

interface QueuedParse {
  surfaceRef: string;
  surfaceKey: string;
  text: string;
  hash: string;
  paneWidth: number | null;
  cacheKey: string;
  waiters: ParseWaiter[];
}

interface ActiveWorkerRequest extends QueuedParse {
  id: number;
  timer: NodeJS.Timeout;
}

interface WorkerMessage {
  type: 'ready' | 'init_error' | 'result' | 'error' | 'disposed';
  id?: number;
  rawOut?: RawTermPrismOutput | null;
  runtimeVersion?: string;
  message?: string;
}

export interface TermPrismManagerOptions {
  assetsDir?: string;
  model?: TermPrismModelId;
  workerTimeoutMs?: number;
}

function hasAllAssets(dir: string, modelFile: string): boolean {
  try {
    if (!fsSync.existsSync(path.join(dir, modelFile))) return false;
    for (const file of ORT_REQUIRED_FILES) {
      if (!fsSync.existsSync(path.join(dir, file))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sha1Short(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export function normalizePaneWidth(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 20 || rounded > 500) return null;
  return rounded;
}

function sanitizeHudSummary(raw: unknown): TermPrismHudSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const composerText = typeof obj.composerText === 'string' ? obj.composerText : null;
  const hints = Array.isArray(obj.hints)
    ? obj.hints.filter((h): h is string => typeof h === 'string' && h.length > 0)
    : [];
  const statusLines = Array.isArray(obj.statusLines)
    ? obj.statusLines.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  let activeSteps: TermPrismHudSummary['activeSteps'] = null;
  if (obj.activeSteps && typeof obj.activeSteps === 'object') {
    const as = obj.activeSteps as Record<string, unknown>;
    if (
      typeof as.completed === 'number' &&
      typeof as.total === 'number' &&
      typeof as.label === 'string'
    ) {
      activeSteps = {
        completed: as.completed,
        total: as.total,
        label: as.label,
      };
    }
  }
  if (composerText === null && hints.length === 0 && statusLines.length === 0 && !activeSteps) {
    return null;
  }
  return { composerText, hints, statusLines, activeSteps };
}

function sanitizeBlock(raw: Record<string, unknown>): TermPrismBlock {
  const block: TermPrismBlock = {
    role: typeof raw.role === 'string' ? raw.role : 'prose',
    text: typeof raw.text === 'string' ? raw.text : '',
  };
  if (typeof raw.baseRole === 'string' && raw.baseRole) {
    block.baseRole = raw.baseRole;
  }
  if (typeof raw.indent === 'number' && Number.isFinite(raw.indent) && raw.indent > 0) {
    block.indent = Math.min(32, Math.round(raw.indent));
  }
  if (raw.promptKind === 'agent' || raw.promptKind === 'shell') {
    block.promptKind = raw.promptKind;
  }
  if (raw.preformatted) block.preformatted = true;
  if (raw.hasBg) block.hasBg = true;
  if (raw.bgKind === 'neutral' || raw.bgKind === 'chromatic' || raw.bgKind === 'none') {
    if (raw.bgKind !== 'none') {
      block.bgKind = raw.bgKind as TermPrismBgKind;
    }
  }
  if (raw.isDim) block.isDim = true;
  if (raw.collapse) block.collapse = true;
  if (raw.coalesce) block.coalesce = true;
  if (typeof raw.timestamp === 'string' && raw.timestamp) block.timestamp = raw.timestamp;
  if (typeof raw.source === 'string' && raw.source) block.source = raw.source;
  if (Array.isArray(raw.spans) && raw.spans.length > 0) {
    block.spans = raw.spans as TermPrismBlock['spans'];
  }
  if (Array.isArray(raw.ansiStyles) && raw.ansiStyles.length > 0) {
    const cleanedStyles: TermPrismAnsiStyle[] = [];
    for (const item of raw.ansiStyles) {
      if (!item || typeof item !== 'object') continue;
      const st = item as Record<string, unknown>;
      if (typeof st.start !== 'number' || typeof st.end !== 'number' || st.end <= st.start) {
        continue;
      }
      const entry: TermPrismAnsiStyle = { start: st.start, end: st.end };
      if (typeof st.tone === 'string' && st.tone) entry.tone = st.tone;
      if (st.bold) entry.bold = true;
      if (st.dim) entry.dim = true;
      cleanedStyles.push(entry);
    }
    if (cleanedStyles.length > 0) {
      block.ansiStyles = cleanedStyles;
    }
  }
  if (raw.progress && typeof raw.progress === 'object') {
    block.progress = raw.progress as TermPrismBlock['progress'];
  }
  if (typeof raw.supersededFrames === 'number' && raw.supersededFrames > 0) {
    block.supersededFrames = raw.supersededFrames;
  }
  if (raw.table && typeof raw.table === 'object') {
    block.table = raw.table as TermPrismBlock['table'];
  }
  if (raw.divider && typeof raw.divider === 'object') {
    const dv = raw.divider as Record<string, unknown>;
    if (typeof dv.label === 'string' && dv.label) {
      block.divider = { label: dv.label } satisfies TermPrismDividerMeta;
    }
  }
  if (raw.checklistItem && typeof raw.checklistItem === 'object') {
    const ci = raw.checklistItem as Record<string, unknown>;
    const state =
      ci.state === 'done' || ci.state === 'active' || ci.state === 'pending' || ci.state === 'failed'
        ? ci.state
        : 'pending';
    if (typeof ci.marker === 'string' && ci.marker) {
      block.checklistItem = {
        state,
        marker: ci.marker,
        treePrefix: typeof ci.treePrefix === 'string' && ci.treePrefix ? ci.treePrefix : null,
        level: typeof ci.level === 'number' && Number.isFinite(ci.level) ? Math.max(0, Math.min(8, Math.round(ci.level))) : 0,
      } satisfies TermPrismChecklistItemMeta;
    }
  }
  if (raw.listItem && typeof raw.listItem === 'object') {
    const li = raw.listItem as Record<string, unknown>;
    if (typeof li.marker === 'string' && li.marker) {
      block.listItem = {
        marker: li.marker,
        ordered: Boolean(li.ordered),
        level: typeof li.level === 'number' && Number.isFinite(li.level) ? Math.max(0, Math.min(8, Math.round(li.level))) : 0,
      } satisfies TermPrismListItemMeta;
    }
  }
  if (raw.toolCall && typeof raw.toolCall === 'object') {
    const tc = raw.toolCall as Record<string, unknown>;
    const kind =
      tc.kind === 'read' ||
      tc.kind === 'run' ||
      tc.kind === 'edit' ||
      tc.kind === 'search' ||
      tc.kind === 'summary' ||
      tc.kind === 'other'
        ? tc.kind
        : 'other';
    if (typeof tc.verb === 'string' && tc.verb) {
      block.toolCall = {
        kind,
        verb: tc.verb,
        detail: typeof tc.detail === 'string' ? tc.detail : '',
        count: typeof tc.count === 'number' && Number.isFinite(tc.count) ? tc.count : null,
      } satisfies TermPrismToolCallMeta;
    }
  }
  if (typeof raw.coalesceCount === 'number' && raw.coalesceCount > 1) {
    block.coalesceCount = raw.coalesceCount;
    if (Array.isArray(raw.coalescedItems)) {
      block.coalescedItems = raw.coalescedItems
        .map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
            return (item as Record<string, unknown>).text as string;
          }
          return '';
        })
        .filter(Boolean);
    }
    if (Array.isArray(raw.latenciesMs)) {
      block.latenciesMs = raw.latenciesMs as number[];
    }
    if (typeof raw.lastTimestamp === 'string' && raw.lastTimestamp) {
      block.lastTimestamp = raw.lastTimestamp;
    }
  }
  if (
    Array.isArray(raw.sourceRange) &&
    raw.sourceRange.length === 2 &&
    typeof raw.sourceRange[0] === 'number' &&
    typeof raw.sourceRange[1] === 'number'
  ) {
    block.sourceRange = [raw.sourceRange[0], raw.sourceRange[1]];
  } else if (raw.sourceRange && typeof raw.sourceRange === 'object') {
    const sr = raw.sourceRange as Record<string, unknown>;
    if (typeof sr.startLine === 'number' && typeof sr.endLine === 'number') {
      block.sourceRange = [sr.startLine, sr.endLine];
    }
  }
  return block;
}

export class TermPrismManager {
  private readonly explicitDir?: string;
  private readonly model: TermPrismModelId;
  private readonly modelFile: string;
  private readonly workerTimeoutOverrideMs?: number;
  private worker: Worker | null = null;
  private workerReady = false;
  private workerAssets: ResolvedAssets | null = null;
  private installPromise: Promise<TermPrismStatus> | null = null;
  private runtimeVersion = RUNTIME_VERSION_FALLBACK;
  private lastError?: string;
  private disposed = false;

  // Off-main-thread inference coordinator with latest-only per-surface coalescing
  private nextRequestId = 1;
  private activeRequest: ActiveWorkerRequest | null = null;
  private pendingBySurface = new Map<string, QueuedParse>();
  private streamWidths = new Map<string, number | null>();
  // Parsed output LRU keyed by `${surfaceKey}\0${paneWidth ?? 'auto'}\0${hash}`
  private resultCache = new Map<string, TermPrismParseResult>();

  // Lightweight runtime counters (exposed for diagnostics & tests)
  private coalescedSkips = 0;
  private workerStarts = 0;

  constructor(options: TermPrismManagerOptions = {}) {
    this.explicitDir = options.assetsDir?.trim() ? path.resolve(options.assetsDir.trim()) : undefined;
    this.model = normalizeTermPrismModel(options.model || 'v6-tiny') as TermPrismModelId;
    this.modelFile = TERMPRISM_MODELS[this.model].filename;
    this.workerTimeoutOverrideMs = options.workerTimeoutMs;
  }

  getRuntimeCounters(): { coalescedSkips: number; workerStarts: number; workerReady: boolean } {
    return {
      coalescedSkips: this.coalescedSkips,
      workerStarts: this.workerStarts,
      workerReady: this.workerReady,
    };
  }

  private resolveAssets(): ResolvedAssets | null {
    if (!fsSync.existsSync(RUNTIME_PATH) || !fsSync.existsSync(TOKENIZER_PATH)) {
      return null;
    }

    const candidates: Array<{ dir: string; source: AssetSource }> = [];
    if (this.explicitDir) {
      candidates.push({ dir: this.explicitDir, source: 'env' });
    } else {
      candidates.push({ dir: DEFAULT_TERMPRISM_DIR, source: 'cache' });
      candidates.push({
        dir: path.join(REPO_ROOT, 'macos', 'build', 'Relay.app', 'Contents', 'Resources', 'termprism'),
        source: 'bundle',
      });
      candidates.push({
        dir: path.resolve(REPO_ROOT, '..', 'Collab', 'TermPrismMarketing'),
        source: 'dev-sibling',
      });
    }

    for (const candidate of candidates) {
      if (hasAllAssets(candidate.dir, this.modelFile)) {
        return {
          dir: candidate.dir,
          source: candidate.source,
          modelFile: this.modelFile,
          modelPath: path.join(candidate.dir, this.modelFile),
          ortMjsPath: path.join(candidate.dir, 'ort.wasm.min.mjs'),
          wasmMjsPath: path.join(candidate.dir, 'ort-wasm-simd-threaded.mjs'),
          wasmBinaryPath: path.join(candidate.dir, 'ort-wasm-simd-threaded.wasm'),
        };
      }
    }
    return null;
  }

  getStatus(): TermPrismStatus {
    const resolved = this.workerAssets ?? this.resolveAssets();
    return {
      available: Boolean(resolved),
      loaded: Boolean(this.worker && this.workerReady),
      installing: Boolean(this.installPromise),
      model: this.model,
      modelFile: this.modelFile,
      source: resolved?.source ?? null,
      assetsDir: resolved?.dir ?? null,
      runtimeVersion: this.runtimeVersion,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  async ensureInstalled(): Promise<TermPrismStatus> {
    const existing = this.resolveAssets();
    if (existing) {
      this.lastError = undefined;
      return this.getStatus();
    }
    if (this.installPromise) {
      return this.installPromise;
    }

    const targetDir = this.explicitDir ?? DEFAULT_TERMPRISM_DIR;
    this.lastError = undefined;
    this.installPromise = (async () => {
      try {
        await downloadTermPrismAssets({
          dir: targetDir,
          model: this.model,
        });
        this.lastError = undefined;
        return this.getStatus();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        throw err;
      } finally {
        this.installPromise = null;
      }
    })();

    return this.installPromise;
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error('TermPrism manager has been disposed');
    }
    if (this.worker) return this.worker;

    const assets = this.resolveAssets();
    if (!assets) {
      const err = new Error(
        `TermPrism assets not installed (${this.modelFile}). Run \`npm run setup:termprism\` or POST /api/termprism/setup.`
      ) as Error & { code?: string };
      err.code = 'TERMPRISM_UNAVAILABLE';
      throw err;
    }

    const worker = new Worker(WORKER_SCRIPT_URL, {
      workerData: {
        runtimePath: RUNTIME_PATH,
        tokenizerPath: TOKENIZER_PATH,
        assets,
        maxSurfaces: MAX_SURFACES,
        runtimeVersionFallback: RUNTIME_VERSION_FALLBACK,
      },
    });
    worker.unref();
    this.worker = worker;
    this.workerReady = false;
    this.workerAssets = assets;
    this.workerStarts += 1;

    worker.on('message', (msg: WorkerMessage) => {
      if (this.worker !== worker) return;
      this.handleWorkerMessage(msg);
    });

    worker.on('error', (err: Error) => {
      if (this.worker !== worker) return;
      this.handleWorkerFailure(worker, err instanceof Error ? err : new Error(String(err)));
    });

    worker.on('exit', (code: number) => {
      if (this.worker !== worker) return;
      if (this.disposed) {
        this.worker = null;
        this.workerReady = false;
        return;
      }
      const err = new Error(
        code === 0 ? 'TermPrism worker exited unexpectedly' : `TermPrism worker exited with code ${code}`
      );
      this.handleWorkerFailure(worker, err);
    });

    return worker;
  }

  private handleWorkerMessage(msg: WorkerMessage): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      this.workerReady = true;
      if (typeof msg.runtimeVersion === 'string' && msg.runtimeVersion) {
        this.runtimeVersion = msg.runtimeVersion;
      }
      this.lastError = undefined;
      return;
    }

    if (msg.type === 'init_error') {
      const worker = this.worker;
      if (worker) {
        this.handleWorkerFailure(worker, new Error(msg.message || 'TermPrism worker initialization failed'));
      }
      return;
    }

    if (msg.type === 'result' || msg.type === 'error') {
      const active = this.activeRequest;
      if (!active || active.id !== msg.id) return;
      clearTimeout(active.timer);
      this.activeRequest = null;

      if (msg.type === 'error') {
        const err = new Error(msg.message || 'TermPrism inference failed');
        this.lastError = err.message;
        for (const w of active.waiters) w.reject(err);
      } else {
        this.workerReady = true;
        if (typeof msg.runtimeVersion === 'string' && msg.runtimeVersion) {
          this.runtimeVersion = msg.runtimeVersion;
        }
        this.lastError = undefined;
        const rawOut = msg.rawOut;
        const blocks = Array.isArray(rawOut?.blocks)
          ? rawOut.blocks.map((b) => sanitizeBlock(b))
          : [];
        const irVersion = typeof rawOut?.irVersion === 'number' ? rawOut.irVersion : undefined;
        const hud = sanitizeHudSummary(rawOut?.hud);

        const result: TermPrismParseResult = {
          surfaceRef: active.surfaceRef,
          hash: active.hash,
          ...(irVersion !== undefined ? { irVersion } : {}),
          blocks,
          ...(hud ? { hud } : {}),
          stats: {
            timingMs: Number((rawOut?.timingMs ?? 0).toFixed(1)),
            inferMs: Number((rawOut?.inferMs ?? 0).toFixed(1)),
            tokenCount: rawOut?.tokenCount ?? 0,
            windowCount: rawOut?.windowCount ?? 0,
            cachedWindows: rawOut?.cachedWindows ?? 0,
            inferredWindows: rawOut?.inferredWindows ?? 0,
            paneWidth: active.paneWidth,
            ...(irVersion !== undefined ? { irVersion } : {}),
            model: this.model,
            runtimeVersion: this.runtimeVersion,
            cacheHit: false,
          },
        };

        if (this.resultCache.size >= MAX_RESULT_CACHE) {
          const oldest = this.resultCache.keys().next().value;
          if (oldest !== undefined) this.resultCache.delete(oldest);
        }
        this.resultCache.set(active.cacheKey, result);
        for (const w of active.waiters) w.resolve(result);
      }

      this.pumpQueue();
    }
  }

  private handleWorkerFailure(worker: Worker, err: Error): void {
    if (this.worker === worker) {
      this.worker = null;
      this.workerReady = false;
    }
    this.lastError = err.message;
    void worker.terminate().catch(() => {});

    const active = this.activeRequest;
    if (active) {
      clearTimeout(active.timer);
      this.activeRequest = null;
      for (const w of active.waiters) w.reject(err);
    }

    // If there are queued requests from subsequent frames, respawn cleanly unless disposed
    if (!this.disposed && this.pendingBySurface.size > 0) {
      // Fail queued requests on init failure (e.g. corrupt assets) to avoid an infinite crash loop
      if (/initialization failed|unavailable/i.test(err.message)) {
        const queued = Array.from(this.pendingBySurface.values());
        this.pendingBySurface.clear();
        for (const item of queued) {
          for (const w of item.waiters) w.reject(err);
        }
        return;
      }
      this.pumpQueue();
    }
  }

  private pumpQueue(): void {
    if (this.disposed || this.activeRequest) return;

    while (this.pendingBySurface.size > 0) {
      const nextEntry = this.pendingBySurface.entries().next().value as [string, QueuedParse] | undefined;
      if (!nextEntry) return;
      const [surfaceKey, queued] = nextEntry;
      this.pendingBySurface.delete(surfaceKey);

      const cached = this.resultCache.get(queued.cacheKey);
      if (cached) {
        this.resultCache.delete(queued.cacheKey);
        this.resultCache.set(queued.cacheKey, cached);
        const hit: TermPrismParseResult = {
          ...cached,
          stats: { ...cached.stats, cacheHit: true },
        };
        for (const w of queued.waiters) w.resolve(hit);
        continue;
      }

      let worker: Worker;
      try {
        worker = this.ensureWorker();
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        for (const w of queued.waiters) w.reject(error);
        continue;
      }

      const id = this.nextRequestId++;
      const timeoutMs =
        this.workerTimeoutOverrideMs ?? (this.workerReady ? WORKER_WARM_TIMEOUT_MS : WORKER_COLD_TIMEOUT_MS);
      const timer = setTimeout(() => {
        if (this.activeRequest?.id !== id) return;
        this.handleWorkerFailure(worker, new Error(`TermPrism inference timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.activeRequest = {
        ...queued,
        id,
        timer,
      };
      this.streamWidths.set(queued.surfaceKey, queued.paneWidth);
      worker.postMessage({
        type: 'parse',
        id,
        surfaceKey: queued.surfaceKey,
        text: queued.text,
        paneWidth: queued.paneWidth,
      });
      return;
    }
  }

  setSurfaceGeometry(surfaceRef: string, paneWidth: number | null | undefined): boolean {
    const surfaceKey = surfaceRef || '_default';
    const normalized = normalizePaneWidth(paneWidth);
    const prev = this.streamWidths.get(surfaceKey);
    if (prev === normalized) return false;
    this.streamWidths.set(surfaceKey, normalized);
    if (this.worker && !this.disposed) {
      this.worker.postMessage({
        type: 'setGeometry',
        surfaceKey,
        paneWidth: normalized,
      });
    }
    return true;
  }

  async parseSurface(
    surfaceRef: string,
    rawText: string,
    opts?: { hash?: string; paneWidth?: number | null }
  ): Promise<TermPrismParseResult> {
    if (this.disposed) {
      throw new Error('TermPrism manager has been disposed');
    }
    const text =
      rawText.length > MAX_INPUT_CHARS ? rawText.slice(rawText.length - MAX_INPUT_CHARS) : rawText;
    const hash = opts?.hash || sha1Short(text);
    const surfaceKey = surfaceRef || '_default';
    const paneWidth =
      opts && 'paneWidth' in opts
        ? normalizePaneWidth(opts.paneWidth)
        : (this.streamWidths.get(surfaceKey) ?? null);
    const cacheKey = `${surfaceKey}\0${paneWidth ?? 'auto'}\0${hash}`;

    const cached = this.resultCache.get(cacheKey);
    if (cached) {
      this.resultCache.delete(cacheKey);
      this.resultCache.set(cacheKey, cached);
      return {
        ...cached,
        stats: {
          ...cached.stats,
          cacheHit: true,
        },
      };
    }

    if (!text.trim()) {
      return {
        surfaceRef,
        hash,
        blocks: [],
        stats: {
          timingMs: 0,
          inferMs: 0,
          tokenCount: 0,
          windowCount: 0,
          cachedWindows: 0,
          inferredWindows: 0,
          paneWidth,
          model: this.model,
          runtimeVersion: this.runtimeVersion,
          cacheHit: false,
        },
      };
    }

    // Fail fast if assets are not installed without enqueueing
    if (!this.worker && !this.resolveAssets()) {
      const err = new Error(
        `TermPrism assets not installed (${this.modelFile}). Run \`npm run setup:termprism\` or POST /api/termprism/setup.`
      ) as Error & { code?: string };
      err.code = 'TERMPRISM_UNAVAILABLE';
      throw err;
    }

    return new Promise<TermPrismParseResult>((resolve, reject) => {
      const waiter: ParseWaiter = { resolve, reject };

      // 1. Dedup if the worker is already computing this exact (surface, width, hash)
      if (this.activeRequest && this.activeRequest.cacheKey === cacheKey) {
        this.activeRequest.waiters.push(waiter);
        return;
      }

      // 2. Latest-only coalescing per surface while waiting in the queue
      const existingQueued = this.pendingBySurface.get(surfaceKey);
      if (existingQueued) {
        if (existingQueued.cacheKey === cacheKey) {
          existingQueued.waiters.push(waiter);
          return;
        }
        // Supersede the stale queued snapshot with the newer frame; waiters receive the fresher result
        this.coalescedSkips += 1;
        existingQueued.surfaceRef = surfaceRef;
        existingQueued.text = text;
        existingQueued.hash = hash;
        existingQueued.paneWidth = paneWidth;
        existingQueued.cacheKey = cacheKey;
        existingQueued.waiters.push(waiter);
        return;
      }

      this.pendingBySurface.set(surfaceKey, {
        surfaceRef,
        surfaceKey,
        text,
        hash,
        paneWidth,
        cacheKey,
        waiters: [waiter],
      });
      this.pumpQueue();
    });
  }

  /**
   * Test/diagnostic helper to simulate an unexpected worker termination and verify respawn.
   */
  async _terminateWorkerForTest(): Promise<void> {
    if (!this.worker) return;
    await this.worker.terminate();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const disposedErr = new Error('TermPrism manager has been disposed');
    if (this.activeRequest) {
      clearTimeout(this.activeRequest.timer);
      const waiters = this.activeRequest.waiters;
      this.activeRequest = null;
      for (const w of waiters) w.reject(disposedErr);
    }
    const queued = Array.from(this.pendingBySurface.values());
    this.pendingBySurface.clear();
    for (const item of queued) {
      for (const w of item.waiters) w.reject(disposedErr);
    }

    this.streamWidths.clear();
    this.resultCache.clear();

    const worker = this.worker;
    this.worker = null;
    this.workerReady = false;
    this.workerAssets = null;
    if (worker) {
      try {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(grace);
            resolve();
          };
          const grace = setTimeout(() => {
            void worker.terminate().finally(finish);
          }, WORKER_DISPOSE_GRACE_MS);
          grace.unref?.();
          worker.once('exit', finish);
          try {
            worker.postMessage({ type: 'dispose' });
          } catch {
            void worker.terminate().finally(finish);
          }
        });
      } catch {
        // Ignore cleanup errors during shutdown
      }
    }
  }
}
