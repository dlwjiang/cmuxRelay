import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

if (!parentPort) {
  throw new Error('termprism-worker.mjs must be run as a Node worker thread');
}

const {
  runtimePath,
  tokenizerPath,
  assets,
  maxSurfaces = 8,
  runtimeVersionFallback = '6.0.0',
} = workerData;

let runtimeMod = null;
let runtimeVersion = runtimeVersionFallback;
let engine = null;
let session = null;
let disposed = false;

const streams = new Map();
const streamWidths = new Map();

async function initEngine() {
  const [rt, tokenizerRaw, ortMod, wasmBytes, modelBytes] = await Promise.all([
    import(pathToFileURL(runtimePath).href),
    fs.readFile(tokenizerPath, 'utf8'),
    import(pathToFileURL(assets.ortMjsPath).href),
    fs.readFile(assets.wasmBinaryPath),
    fs.readFile(assets.modelPath),
  ]);

  const tokenizerJson = JSON.parse(tokenizerRaw);
  const ort = ortMod.InferenceSession ? ortMod : ortMod.default;
  if (!ort?.InferenceSession || !ort?.env?.wasm) {
    throw new Error('Failed to initialize ONNX Runtime Web module in worker');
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

  session = await ort.InferenceSession.create(
    new Uint8Array(modelBytes.buffer, modelBytes.byteOffset, modelBytes.byteLength),
    {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    }
  );

  runtimeMod = rt;
  runtimeVersion = rt.RUNTIME_VERSION || runtimeVersionFallback;
  engine = new rt.TermPrismEngine(ort, session, tokenizerJson);
}

function getOrCreateStream(surfaceKey, paneWidth) {
  const existing = streams.get(surfaceKey);
  if (existing) {
    streams.delete(surfaceKey);
    streams.set(surfaceKey, existing);
    const prevWidth = streamWidths.get(surfaceKey);
    if (prevWidth !== paneWidth) {
      existing.setOptions?.({ paneWidth });
      streamWidths.set(surfaceKey, paneWidth);
    }
    return existing;
  }
  if (streams.size >= maxSurfaces) {
    const oldest = streams.keys().next().value;
    if (oldest !== undefined) {
      streams.delete(oldest);
      streamWidths.delete(oldest);
    }
  }
  const isV6 = (engine.irVersion ?? 4) >= 6;
  const stream = new runtimeMod.TermPrismStream(engine, {
    paneWidth,
    inputMode: 'transcript',
    dropAnsi: false,
    spanMode: 'auto',
    windowTokens: isV6 ? 1024 : 512,
    strideTokens: isV6 ? 768 : 384,
    singlePassLimit: isV6 ? 1024 : 512,
  });
  streams.set(surfaceKey, stream);
  streamWidths.set(surfaceKey, paneWidth);
  return stream;
}

const initPromise = initEngine()
  .then(() => {
    if (!disposed) {
      parentPort.postMessage({ type: 'ready', runtimeVersion });
    }
  })
  .catch((err) => {
    parentPort.postMessage({
      type: 'init_error',
      message: err instanceof Error ? err.message : String(err),
    });
  });

let parseTail = Promise.resolve();

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'setGeometry') {
    const { surfaceKey, paneWidth } = msg;
    streamWidths.set(surfaceKey, paneWidth ?? null);
    const existing = streams.get(surfaceKey);
    if (existing?.setOptions) {
      existing.setOptions({ paneWidth: paneWidth ?? null });
    }
    return;
  }

  if (msg.type === 'dispose') {
    disposed = true;
    streams.clear();
    streamWidths.clear();
    parseTail = parseTail
      .catch(() => {})
      .then(async () => {
        if (session?.release) {
          try {
            await session.release();
          } catch {
            // ignore release error
          }
        }
        session = null;
        engine = null;
        parentPort.postMessage({ type: 'disposed' });
        parentPort.close();
      });
    return;
  }

  if (msg.type === 'parse') {
    const { id, surfaceKey, text, paneWidth } = msg;
    parseTail = parseTail
      .catch(() => {})
      .then(async () => {
        if (disposed) {
          parentPort.postMessage({
            type: 'error',
            id,
            message: 'TermPrism worker has been disposed',
          });
          return;
        }
        await initPromise;
        if (!engine || !runtimeMod) {
          throw new Error('TermPrism engine unavailable in worker');
        }
        const stream = getOrCreateStream(surfaceKey, paneWidth ?? null);
        const rawOut = await stream.setText(text);
        if (disposed) return;
        parentPort.postMessage({
          type: 'result',
          id,
          rawOut,
          runtimeVersion,
        });
      })
      .catch((err) => {
        if (!disposed) {
          parentPort.postMessage({
            type: 'error',
            id,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
  }
});
