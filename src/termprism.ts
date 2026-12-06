import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_TERMPRISM_DIR,
  TERMPRISM_MODELS,
  downloadTermPrismAssets,
  normalizeTermPrismModel,
} from '../scripts/setup-termprism.mjs';
import type {
  TermPrismAnsiStyle,
  TermPrismBlock,
  TermPrismModelId,
  TermPrismParseResult,
  TermPrismStatus,
} from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(REPO_ROOT, 'vendor', 'termprism');
const RUNTIME_PATH = path.join(VENDOR_DIR, 'termprism_runtime.mjs');
const TOKENIZER_PATH = path.join(VENDOR_DIR, 'tokenizer.json');

const ORT_REQUIRED_FILES = [
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
] as const;

const MAX_SURFACES = 8;
const MAX_RESULT_CACHE = 24;
const MAX_INPUT_CHARS = 160_000;
const RUNTIME_VERSION_FALLBACK = '3.0.0';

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

interface RawTermPrismStream {
  setText(rawText: string): Promise<RawTermPrismOutput | null>;
  setOptions?(options: Record<string, unknown>): void;
  reset(): void;
}

interface RawTermPrismOutput {
  blocks: Array<Record<string, unknown>>;
  timingMs?: number;
  inferMs?: number;
  tokenCount?: number;
  windowCount?: number;
  cachedWindows?: number;
  inferredWindows?: number;
}

interface RawRuntimeModule {
  RUNTIME_VERSION?: string;
  TermPrismEngine: new (ort: unknown, session: unknown, tokenizerJson: unknown) => unknown;
  TermPrismStream: new (engine: unknown, options?: Record<string, unknown>) => RawTermPrismStream;
}

interface LoadedEngine {
  runtime: RawRuntimeModule;
  runtimeVersion: string;
  engine: unknown;
  session: { release?: () => Promise<void> };
  assets: ResolvedAssets;
}

export interface TermPrismManagerOptions {
  assetsDir?: string;
  model?: TermPrismModelId;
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

function sanitizeBlock(raw: Record<string, unknown>): TermPrismBlock {
  const block: TermPrismBlock = {
    role: typeof raw.role === 'string' ? raw.role : 'prose',
    text: typeof raw.text === 'string' ? raw.text : '',
  };
  if (typeof raw.indent === 'number' && Number.isFinite(raw.indent) && raw.indent > 0) {
    block.indent = Math.min(32, Math.round(raw.indent));
  }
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
  if (typeof raw.coalesceCount === 'number' && raw.coalesceCount > 1) {
    block.coalesceCount = raw.coalesceCount;
    if (Array.isArray(raw.coalescedItems)) {
      block.coalescedItems = raw.coalescedItems as string[];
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
  }
  return block;
}

export class TermPrismManager {
  private readonly explicitDir?: string;
  private readonly model: TermPrismModelId;
  private readonly modelFile: string;
  private loaded: LoadedEngine | null = null;
  private loadPromise: Promise<LoadedEngine> | null = null;
  private installPromise: Promise<TermPrismStatus> | null = null;
  private runtimeVersion = RUNTIME_VERSION_FALLBACK;
  private lastError?: string;
  private disposed = false;

  // Single-threaded WASM ORT inference queue
  private inferTail: Promise<unknown> = Promise.resolve();
  // Per-surface incremental TermPrismStream LRU and its configured paneWidth
  private streams = new Map<string, RawTermPrismStream>();
  private streamWidths = new Map<string, number | null>();
  // Parsed output LRU keyed by `${surfaceKey}\0${paneWidth ?? 'auto'}\0${hash}`
  private resultCache = new Map<string, TermPrismParseResult>();

  constructor(options: TermPrismManagerOptions = {}) {
    this.explicitDir = options.assetsDir?.trim() ? path.resolve(options.assetsDir.trim()) : undefined;
    this.model = normalizeTermPrismModel(options.model || 'v4-tiny') as TermPrismModelId;
    this.modelFile = TERMPRISM_MODELS[this.model].filename;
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
    const resolved = this.loaded?.assets ?? this.resolveAssets();
    return {
      available: Boolean(resolved),
      loaded: Boolean(this.loaded),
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

  private async loadEngine(): Promise<LoadedEngine> {
    if (this.disposed) {
      throw new Error('TermPrism manager has been disposed');
    }
    if (this.loaded) return this.loaded;
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      const assets = this.resolveAssets();
      if (!assets) {
        const err = new Error(
          `TermPrism assets not installed (${this.modelFile}). Run \`npm run setup:termprism\` or POST /api/termprism/setup.`
        ) as Error & { code?: string };
        err.code = 'TERMPRISM_UNAVAILABLE';
        throw err;
      }

      const [runtimeMod, tokenizerRaw, ortMod, wasmBytes, modelBytes] = await Promise.all([
        import(pathToFileURL(RUNTIME_PATH).href) as Promise<RawRuntimeModule>,
        fs.readFile(TOKENIZER_PATH, 'utf8'),
        import(pathToFileURL(assets.ortMjsPath).href) as Promise<Record<string, unknown>>,
        fs.readFile(assets.wasmBinaryPath),
        fs.readFile(assets.modelPath),
      ]);

      const tokenizerJson = JSON.parse(tokenizerRaw);
      const ort = (ortMod.InferenceSession ? ortMod : ortMod.default) as {
        env: {
          logLevel?: string;
          wasm: {
            numThreads: number;
            simd: boolean;
            proxy: boolean;
            wasmBinary?: Uint8Array;
            wasmPaths?: string | { mjs?: string; wasm?: string };
          };
        };
        InferenceSession: {
          create(
            bytes: Uint8Array,
            options?: Record<string, unknown>
          ): Promise<{ release?: () => Promise<void> }>;
        };
      };

      if (!ort?.InferenceSession || !ort?.env?.wasm) {
        throw new Error('Failed to initialize ONNX Runtime Web module');
      }

      ort.env.logLevel = 'error';
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = true;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmBinary = new Uint8Array(
        wasmBytes.buffer,
        wasmBytes.byteOffset,
        wasmBytes.byteLength
      );
      ort.env.wasm.wasmPaths = {
        mjs: pathToFileURL(assets.wasmMjsPath).href,
      };

      const session = await ort.InferenceSession.create(
        new Uint8Array(modelBytes.buffer, modelBytes.byteOffset, modelBytes.byteLength),
        {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        }
      );

      const engine = new runtimeMod.TermPrismEngine(ort, session, tokenizerJson);
      this.runtimeVersion = runtimeMod.RUNTIME_VERSION || RUNTIME_VERSION_FALLBACK;
      const loaded: LoadedEngine = {
        runtime: runtimeMod,
        runtimeVersion: this.runtimeVersion,
        engine,
        session,
        assets,
      };
      this.loaded = loaded;
      this.lastError = undefined;
      return loaded;
    })().catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.loadPromise = null;
      throw err;
    });

    return this.loadPromise;
  }

  setSurfaceGeometry(surfaceRef: string, paneWidth: number | null | undefined): boolean {
    const surfaceKey = surfaceRef || '_default';
    const normalized = normalizePaneWidth(paneWidth);
    const prev = this.streamWidths.get(surfaceKey);
    if (prev === normalized) return false;
    this.streamWidths.set(surfaceKey, normalized);
    const existing = this.streams.get(surfaceKey);
    if (existing?.setOptions) {
      existing.setOptions({ paneWidth: normalized });
    }
    return true;
  }

  private getOrCreateStream(
    loaded: LoadedEngine,
    surfaceKey: string,
    paneWidth: number | null
  ): RawTermPrismStream {
    const existing = this.streams.get(surfaceKey);
    if (existing) {
      this.streams.delete(surfaceKey);
      this.streams.set(surfaceKey, existing);
      const prevWidth = this.streamWidths.get(surfaceKey);
      if (prevWidth !== paneWidth) {
        existing.setOptions?.({ paneWidth });
        this.streamWidths.set(surfaceKey, paneWidth);
      }
      return existing;
    }
    if (this.streams.size >= MAX_SURFACES) {
      const oldest = this.streams.keys().next().value;
      if (oldest !== undefined) {
        this.streams.delete(oldest);
        this.streamWidths.delete(oldest);
      }
    }
    const stream = new loaded.runtime.TermPrismStream(loaded.engine, {
      paneWidth,
      inputMode: 'transcript',
      dropAnsi: false,
      spanMode: 'auto',
      windowTokens: 512,
      strideTokens: 384,
      singlePassLimit: 512,
    });
    this.streams.set(surfaceKey, stream);
    this.streamWidths.set(surfaceKey, paneWidth);
    return stream;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.inferTail.then(fn, fn);
    this.inferTail = next.catch(() => {});
    return next;
  }

  async parseSurface(
    surfaceRef: string,
    rawText: string,
    opts?: { hash?: string; paneWidth?: number | null }
  ): Promise<TermPrismParseResult> {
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
      const empty: TermPrismParseResult = {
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
      return empty;
    }

    return this.enqueue(async () => {
      // Double-check cache once inside the serialized queue (coalesces concurrent requests)
      const again = this.resultCache.get(cacheKey);
      if (again) {
        return {
          ...again,
          stats: {
            ...again.stats,
            cacheHit: true,
          },
        };
      }

      const loaded = await this.loadEngine();
      const stream = this.getOrCreateStream(loaded, surfaceKey, paneWidth);
      const rawOut = await stream.setText(text);
      const blocks = Array.isArray(rawOut?.blocks)
        ? rawOut.blocks.map((b) => sanitizeBlock(b))
        : [];

      const result: TermPrismParseResult = {
        surfaceRef,
        hash,
        blocks,
        stats: {
          timingMs: Number((rawOut?.timingMs ?? 0).toFixed(1)),
          inferMs: Number((rawOut?.inferMs ?? 0).toFixed(1)),
          tokenCount: rawOut?.tokenCount ?? 0,
          windowCount: rawOut?.windowCount ?? 0,
          cachedWindows: rawOut?.cachedWindows ?? 0,
          inferredWindows: rawOut?.inferredWindows ?? 0,
          paneWidth,
          model: this.model,
          runtimeVersion: loaded.runtimeVersion,
          cacheHit: false,
        },
      };

      if (this.resultCache.size >= MAX_RESULT_CACHE) {
        const oldest = this.resultCache.keys().next().value;
        if (oldest !== undefined) this.resultCache.delete(oldest);
      }
      this.resultCache.set(cacheKey, result);
      return result;
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.streams.clear();
    this.streamWidths.clear();
    this.resultCache.clear();
    const session = this.loaded?.session;
    this.loaded = null;
    this.loadPromise = null;
    if (session?.release) {
      try {
        await session.release();
      } catch {
        // Ignore ONNX session cleanup errors during shutdown
      }
    }
  }
}
