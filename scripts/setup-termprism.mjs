#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_TERMPRISM_DIR = path.join(os.homedir(), '.local', 'share', 'cmux-remote', 'termprism');
export const ORT_WEB_VERSION = '1.31.1';

export const TERMPRISM_MODELS = {
  'v6-tiny': {
    id: 'v6-tiny',
    filename: 'termprism_v6_tiny_int8.onnx',
    sha256: 'c7bf885066e962760ee19c72372141dba6b62744e138d1af2e13cf1f2f0a2c2e',
    urls: [
      'https://huggingface.co/dlwj/termprism-v6/resolve/main/termprism_v6_tiny_int8.onnx',
      'https://huggingface.co/dlwj/termprism-v5/resolve/main/termprism_v6_tiny_int8.onnx',
    ],
  },
  'v5-tiny': {
    id: 'v5-tiny',
    filename: 'termprism_v5_tiny_int8.onnx',
    sha256: '448e6ab2e1257d2e91d6182012e85449b2c6cc84a32646bc6fe5eb589beef116',
    urls: [
      'https://huggingface.co/dlwj/termprism-v5/resolve/main/termprism_v5_tiny_int8.onnx',
      'https://huggingface.co/dlwj/termprism-v4/resolve/main/termprism_v5_tiny_int8.onnx',
    ],
  },
  'v4-tiny': {
    id: 'v4-tiny',
    filename: 'termprism_v4_tiny_int8.onnx',
    sha256: '9a6dff33cd167e869ec8120af03a60840d5239dd0fc45efb37b171149defa5db',
    urls: [
      'https://huggingface.co/dlwj/termprism-v4/resolve/main/termprism_v4_tiny_int8.onnx',
      'https://huggingface.co/dlwj/termprism-v3/resolve/main/termprism_v4_tiny_int8.onnx',
    ],
  },
  'v3-tiny': {
    id: 'v3-tiny',
    filename: 'termprism_v3_tiny_int8.onnx',
    sha256: '54659279105f893fdcce6ea5abd9428cb0e211d61748d7dd7475320281318c66',
    urls: [
      'https://huggingface.co/dlwj/termprism-v3/resolve/main/termprism_v3_tiny_int8.onnx',
    ],
  },
  'v3-small': {
    id: 'v3-small',
    filename: 'termprism_v3_small_int8.onnx',
    sha256: '566fd49951f9c308be268f9728cae6b359b24cb68f09566cda28287c47d6226f',
    urls: [
      'https://huggingface.co/dlwj/termprism-v3/resolve/main/termprism_v3_small_int8.onnx',
    ],
  },
};

export const TERMPRISM_ORT_FILES = [
  {
    filename: 'ort.wasm.min.mjs',
    sha256: 'c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234',
    urls: [
      `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WEB_VERSION}/dist/ort.wasm.min.mjs`,
      `https://unpkg.com/onnxruntime-web@${ORT_WEB_VERSION}/dist/ort.wasm.min.mjs`,
    ],
  },
  {
    filename: 'ort-wasm-simd-threaded.mjs',
    sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
    urls: [
      `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WEB_VERSION}/dist/ort-wasm-simd-threaded.mjs`,
      `https://unpkg.com/onnxruntime-web@${ORT_WEB_VERSION}/dist/ort-wasm-simd-threaded.mjs`,
    ],
  },
  {
    filename: 'ort-wasm-simd-threaded.wasm',
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
    urls: [
      `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_WEB_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
      `https://unpkg.com/onnxruntime-web@${ORT_WEB_VERSION}/dist/ort-wasm-simd-threaded.wasm`,
    ],
  },
];

export function normalizeTermPrismModel(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'v3-small' || value === 'small') return 'v3-small';
  if (value === 'v3-tiny' || value === 'v3') return 'v3-tiny';
  if (value === 'v4-tiny' || value === 'v4') return 'v4-tiny';
  if (value === 'v5-tiny' || value === 'v5' || value === 'v5-tiny-agent-ir') return 'v5-tiny';
  return 'v6-tiny';
}

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function fileMatchesSha256(filePath, expectedSha) {
  try {
    const actual = await sha256File(filePath);
    return actual === expectedSha;
  } catch {
    return false;
  }
}

async function downloadVerifiedFile(spec, destDir, { force = false, onProgress } = {}) {
  const destPath = path.join(destDir, spec.filename);
  if (!force && (await fileMatchesSha256(destPath, spec.sha256))) {
    onProgress?.({ file: spec.filename, status: 'cached', path: destPath });
    return { filename: spec.filename, status: 'cached', path: destPath };
  }

  let lastError = null;
  for (const url of spec.urls) {
    const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      onProgress?.({ file: spec.filename, status: 'downloading', url });
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'cmux-relay-termprism-setup/1.0' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
      if (spec.sha256 && actualSha !== spec.sha256) {
        throw new Error(`SHA-256 mismatch for ${spec.filename}: expected ${spec.sha256}, got ${actualSha}`);
      }
      await fs.writeFile(tmpPath, bytes);
      await fs.rename(tmpPath, destPath);
      onProgress?.({ file: spec.filename, status: 'downloaded', bytes: bytes.length, path: destPath });
      return { filename: spec.filename, status: 'downloaded', bytes: bytes.length, path: destPath };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
  throw new Error(`Failed to download ${spec.filename}: ${lastError?.message || 'unknown error'}`);
}

export async function downloadTermPrismAssets({
  dir = DEFAULT_TERMPRISM_DIR,
  model = 'v6-tiny',
  force = false,
  onProgress,
} = {}) {
  const modelKey = normalizeTermPrismModel(model);
  const modelSpec = TERMPRISM_MODELS[modelKey];
  await fs.mkdir(dir, { recursive: true });
  const specs = [modelSpec, ...TERMPRISM_ORT_FILES];
  const results = [];
  for (const spec of specs) {
    results.push(await downloadVerifiedFile(spec, dir, { force, onProgress }));
  }
  return { dir, model: modelKey, files: results };
}

async function main() {
  const args = process.argv.slice(2);
  let dir = process.env.TERMPRISM_DIR?.trim() || DEFAULT_TERMPRISM_DIR;
  let model = normalizeTermPrismModel(process.env.TERMPRISM_MODEL || 'v6-tiny');
  let force = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dir' && args[i + 1]) {
      dir = path.resolve(args[++i]);
    } else if (a === '--model' && args[i + 1]) {
      model = normalizeTermPrismModel(args[++i]);
    } else if (a === '--force') {
      force = true;
    } else if (a === '-h' || a === '--help') {
      console.log(`Usage: node scripts/setup-termprism.mjs [--model v6-tiny|v5-tiny|v4-tiny|v3-tiny|v3-small] [--dir <path>] [--force]`);
      process.exit(0);
    }
  }

  console.log(`Setting up TermPrism (${model}) in ${dir} ...`);
  const out = await downloadTermPrismAssets({
    dir,
    model,
    force,
    onProgress(ev) {
      if (ev.status === 'cached') {
        console.log(`  ✓ ${ev.file} (verified)`);
      } else if (ev.status === 'downloading') {
        console.log(`  ↓ ${ev.file} from ${ev.url}`);
      } else if (ev.status === 'downloaded') {
        const mb = (ev.bytes / (1024 * 1024)).toFixed(2);
        console.log(`  ✓ ${ev.file} (${mb} MB, SHA-256 verified)`);
      }
    },
  });
  console.log(`TermPrism ${out.model} is ready in ${out.dir}`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`TermPrism setup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
