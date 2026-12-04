import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sharedProcessLimiter } from './limiter.ts';
import type { GitDiffResult, GitDiffState } from './types.ts';

const MAX_DIFF_BYTES = 120_000;
const MAX_STATUS_BYTES = 64_000;
const GIT_TIMEOUT_MS = 5000;
const GIT_CACHE_TTL_MS = 4000;
const MAX_CACHE_ENTRIES = 24;

const SAFE_GIT_FLAGS = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.external=',
  '-c',
  'core.pager=cat',
  '-c',
  'core.quotePath=false',
];

const activeGitChildren = new Set<ChildProcess>();
const inFlightDiffs = new Map<string, Promise<GitDiffResult>>();

interface CachedDiffEntry {
  result: GitDiffResult;
  fetchedAt: number;
  gitDir?: string;
  fingerprint?: string;
}

const diffCache = new Map<string, CachedDiffEntry>();

const gitMetrics = {
  spawns: 0,
  cacheHits: 0,
  singleFlightMerges: 0,
};

export function getGitMetrics(): Record<string, number> {
  return { ...gitMetrics };
}

export function clearGitDiffCache(): void {
  diffCache.clear();
}

export async function disposeGitProcesses(): Promise<void> {
  const children = Array.from(activeGitChildren);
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
      for (const child of activeGitChildren) {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }
      resolve();
    }, 1000);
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
        child.once('error', doneOne);
      }
    }
  });
}

function minimalGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
    HOME: process.env.HOME || '',
    LANG: 'en_US.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

interface BoundedExecResult {
  stdout: string;
  stderr: string;
  truncated: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

function runGitBounded(
  cwd: string,
  args: string[],
  maxBytes: number
): Promise<BoundedExecResult> {
  return sharedProcessLimiter.run(
    () =>
      new Promise((resolve, reject) => {
        gitMetrics.spawns += 1;
        const child = spawn('git', [...SAFE_GIT_FLAGS, ...args], {
          cwd,
          env: minimalGitEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        activeGitChildren.add(child);

        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let outBytes = 0;
        let errBytes = 0;
        let truncated = false;
        let timedOut = false;
        let settled = false;
        let killEscalation: NodeJS.Timeout | null = null;

        const killChild = () => {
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
            }, 1000);
            killEscalation.unref();
          }
        };

        const cleanup = () => {
          clearTimeout(timer);
          if (killEscalation) clearTimeout(killEscalation);
          activeGitChildren.delete(child);
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, GIT_TIMEOUT_MS);

        child.stdout.on('data', (chunk: Buffer) => {
          if (truncated) return;
          if (outBytes + chunk.length > maxBytes) {
            const remaining = maxBytes - outBytes;
            if (remaining > 0) {
              outChunks.push(chunk.subarray(0, remaining));
              outBytes += remaining;
            }
            truncated = true;
            killChild();
            return;
          }
          outChunks.push(chunk);
          outBytes += chunk.length;
        });

        child.stderr.on('data', (chunk: Buffer) => {
          if (errBytes < 4096) {
            errChunks.push(chunk.subarray(0, 4096 - errBytes));
            errBytes += Math.min(chunk.length, 4096 - errBytes);
          }
        });

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });

        child.on('close', (code, signal) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8').trim(),
            truncated,
            code,
            signal,
            timedOut,
          });
        });
      }),
    { priority: 'background', queueTimeoutMs: GIT_TIMEOUT_MS }
  );
}

async function computeGitFingerprint(cwd: string, gitDir: string): Promise<string | undefined> {
  try {
    const resolvedGitDir = path.isAbsolute(gitDir) ? gitDir : path.resolve(cwd, gitDir);
    const statSafe = async (target: string): Promise<string> => {
      try {
        const st = await fs.stat(target);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return 'none';
      }
    };
    const [headStat, indexStat, configStat, cwdStat] = await Promise.all([
      statSafe(path.join(resolvedGitDir, 'HEAD')),
      statSafe(path.join(resolvedGitDir, 'index')),
      statSafe(path.join(resolvedGitDir, 'config')),
      statSafe(cwd),
    ]);
    return `${headStat}|${indexStat}|${configStat}|${cwdStat}`;
  } catch {
    return undefined;
  }
}

export function parseStatusShortWithBranch(raw: string): {
  branch?: string;
  statusShort: string;
  hasStaged: boolean;
  hasUnstaged: boolean;
} {
  const lines = raw.split('\n');
  let branch: string | undefined;
  const statusLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.startsWith('## ')) {
      const header = line.slice(3).trim();
      if (header.startsWith('HEAD (no branch)')) {
        branch = 'HEAD';
      } else if (header.startsWith('No commits yet on ')) {
        branch = header.slice('No commits yet on '.length).trim() || undefined;
      } else if (header.startsWith('Initial commit on ')) {
        branch = header.slice('Initial commit on '.length).trim() || undefined;
      } else {
        const dots = header.indexOf('...');
        const rawBranch = dots !== -1 ? header.slice(0, dots) : header;
        branch = rawBranch.trim() || undefined;
      }
      continue;
    }
    if (line.length > 0) {
      statusLines.push(line);
    }
  }

  let hasStaged = false;
  let hasUnstaged = false;
  for (const line of statusLines) {
    if (line.length < 2) continue;
    const x = line[0];
    const y = line[1];
    if (x === '?' && y === '?') continue;
    if (x === '!' && y === '!') continue;
    if (x !== ' ') hasStaged = true;
    if (y !== ' ') hasUnstaged = true;
  }

  return {
    branch,
    statusShort: statusLines.join('\n'),
    hasStaged,
    hasUnstaged,
  };
}

function storeCache(cwd: string, entry: CachedDiffEntry): void {
  if (diffCache.size >= MAX_CACHE_ENTRIES && !diffCache.has(cwd)) {
    const oldest = diffCache.keys().next().value;
    if (oldest) diffCache.delete(oldest);
  }
  diffCache.set(cwd, entry);
}

export async function getGitDiff(
  cwd: string,
  options?: { fresh?: boolean }
): Promise<GitDiffResult> {
  if (!cwd) {
    return {
      cwd: '',
      isGitRepo: false,
      diffState: 'error',
      statusShort: '',
      diff: '',
      truncated: false,
      error: 'Workspace has no working directory.',
    };
  }

  const fresh = options?.fresh === true;
  if (!fresh) {
    const cached = diffCache.get(cwd);
    if (cached && Date.now() - cached.fetchedAt < GIT_CACHE_TTL_MS) {
      if (!cached.gitDir) {
        gitMetrics.cacheHits += 1;
        return { ...cached.result };
      }
      const currentFp = await computeGitFingerprint(cwd, cached.gitDir);
      if (currentFp && cached.fingerprint && currentFp === cached.fingerprint) {
        gitMetrics.cacheHits += 1;
        return { ...cached.result };
      }
    }
  }

  const flightKey = `${cwd}::${fresh ? 'fresh' : 'cached'}`;
  const existing = inFlightDiffs.get(flightKey);
  if (existing) {
    gitMetrics.singleFlightMerges += 1;
    return existing;
  }

  const promise = computeGitDiffUncached(cwd).finally(() => {
    if (inFlightDiffs.get(flightKey) === promise) {
      inFlightDiffs.delete(flightKey);
    }
  });
  inFlightDiffs.set(flightKey, promise);
  return promise;
}

async function computeGitDiffUncached(cwd: string): Promise<GitDiffResult> {
  try {
    // 1. Single probe for inside-work-tree + git-dir
    const probe = await runGitBounded(cwd, ['rev-parse', '--is-inside-work-tree', '--git-dir'], 512);
    if (probe.timedOut) {
      return {
        cwd,
        isGitRepo: false,
        diffState: 'error',
        statusShort: '',
        diff: '',
        truncated: false,
        error: 'git repository probe timed out',
      };
    }
    const probeLines = probe.stdout.trim().split('\n').map((l) => l.trim());
    if (probe.code !== 0 || probeLines[0] !== 'true') {
      const nonRepo: GitDiffResult = {
        cwd,
        isGitRepo: false,
        diffState: 'clean',
        statusShort: '',
        diff: '',
        truncated: false,
      };
      storeCache(cwd, { result: nonRepo, fetchedAt: Date.now() });
      return nonRepo;
    }
    const gitDir = probeLines[1] || '.git';

    // 2. Refuse repositories with configured executable clean/process filters (fail-closed)
    const filterProbe = await runGitBounded(
      cwd,
      ['config', '--get-regexp', '^filter\\..*\\.(clean|process)$'],
      8192
    );
    if (filterProbe.timedOut) {
      return {
        cwd,
        isGitRepo: true,
        diffState: 'error',
        statusShort: '',
        diff: '',
        truncated: false,
        error: 'git filter safety check timed out',
      };
    }
    if (filterProbe.truncated || (filterProbe.code !== 0 && filterProbe.code !== 1)) {
      return {
        cwd,
        isGitRepo: true,
        diffState: 'error',
        statusShort: '',
        diff: '',
        truncated: false,
        error: 'git filter safety check failed closed',
      };
    }
    if (filterProbe.code === 0 && filterProbe.stdout.trim().length > 0) {
      return {
        cwd,
        isGitRepo: true,
        diffState: 'error',
        statusShort: '',
        diff: '',
        truncated: false,
        error: 'Refusing git diff on repository with executable clean/process filters configured.',
      };
    }

    // 3. Combined branch + short status in a single process (ignore submodules so submodule filters never execute)
    const statusRes = await runGitBounded(
      cwd,
      ['status', '--short', '--branch', '--ignore-submodules=all'],
      MAX_STATUS_BYTES
    );
    if (!statusRes.truncated && (statusRes.timedOut || statusRes.code !== 0)) {
      return {
        cwd,
        isGitRepo: true,
        diffState: 'error',
        statusShort: '',
        diff: '',
        truncated: false,
        error: statusRes.timedOut
          ? 'git diff timed out'
          : statusRes.stderr ||
            (statusRes.signal ? `git status terminated by ${statusRes.signal}` : 'git status failed'),
      };
    }

    const parsedStatus = parseStatusShortWithBranch(statusRes.stdout);
    const needStaged = parsedStatus.hasStaged || statusRes.truncated;
    const needUnstaged = parsedStatus.hasUnstaged || statusRes.truncated;

    // 4. Only spawn staged / unstaged diff processes when status indicates tracked changes
    const emptyRes: BoundedExecResult = {
      stdout: '',
      stderr: '',
      truncated: false,
      code: 0,
      signal: null,
      timedOut: false,
    };
    const [stagedRes, unstagedRes] = await Promise.all([
      needStaged
        ? runGitBounded(
            cwd,
            [
              '-c',
              'diff.submodule=short',
              'diff',
              '--cached',
              '--no-color',
              '--no-ext-diff',
              '--no-textconv',
              '--ignore-submodules=all',
            ],
            MAX_DIFF_BYTES
          )
        : Promise.resolve(emptyRes),
      needUnstaged
        ? runGitBounded(
            cwd,
            [
              '-c',
              'diff.submodule=short',
              'diff',
              '--no-color',
              '--no-ext-diff',
              '--no-textconv',
              '--ignore-submodules=all',
            ],
            MAX_DIFF_BYTES
          )
        : Promise.resolve(emptyRes),
    ]);

    const failed = [stagedRes, unstagedRes].find(
      (r) => !r.truncated && (r.timedOut || r.code !== 0)
    );
    if (failed) {
      return {
        cwd,
        isGitRepo: true,
        branch: parsedStatus.branch,
        diffState: 'error',
        statusShort: parsedStatus.statusShort,
        diff: '',
        truncated: false,
        error: failed.timedOut
          ? 'git diff timed out'
          : failed.stderr ||
            (failed.signal ? `git diff terminated by ${failed.signal}` : 'git diff failed'),
      };
    }

    const parts: string[] = [];
    if (stagedRes.stdout.trim()) {
      parts.push('# Staged changes\n' + stagedRes.stdout.trimEnd());
    }
    if (unstagedRes.stdout.trim()) {
      parts.push('# Unstaged changes\n' + unstagedRes.stdout.trimEnd());
    }

    let combined = parts.join('\n\n');
    let truncated = stagedRes.truncated || unstagedRes.truncated || statusRes.truncated;
    if (combined.length > MAX_DIFF_BYTES) {
      combined = combined.slice(0, MAX_DIFF_BYTES);
      truncated = true;
    }
    if (truncated && combined) {
      combined += '\n\n... [diff truncated at 120 KB]';
    }

    const statusShort = parsedStatus.statusShort;
    let diffState: GitDiffState = 'clean';
    if (truncated) {
      diffState = 'truncated';
    } else if (combined.trim()) {
      diffState = 'dirty';
    } else if (statusShort.trim()) {
      diffState = 'untracked_only';
    }

    const result: GitDiffResult = {
      cwd,
      isGitRepo: true,
      branch: parsedStatus.branch,
      diffState,
      statusShort,
      diff: combined,
      truncated,
    };

    // Only cache clean/untracked_only/dirty results with a valid fingerprint
    const fingerprint = await computeGitFingerprint(cwd, gitDir);
    if (fingerprint) {
      storeCache(cwd, {
        result,
        fetchedAt: Date.now(),
        gitDir,
        fingerprint,
      });
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      cwd,
      isGitRepo: false,
      diffState: 'error',
      statusShort: '',
      diff: '',
      truncated: false,
      error: message.slice(0, 240),
    };
  }
}
