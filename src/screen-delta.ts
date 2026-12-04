import type { ScreenDelta, ScreenSnapshot } from './types.ts';

const MAX_DELTA_RATIO = 0.6;
const MIN_TEXT_BYTES_FOR_DELTA = 128;

/**
 * Compute a compact line-level splice delta transforming `prevLines` into `nextLines`.
 * Supports both in-place edits (spinner updates, prompts) and rolling-window scrollback
 * shifts where lines drop off the front of a fixed-height capture.
 *
 * Returns `null` when a full snapshot is smaller or safer (e.g. massive redraw / alt-screen).
 */
export function computeScreenDelta(
  prevLines: string[],
  nextLines: string[],
  meta: {
    epoch: string;
    baseRev: number;
    rev: number;
    snapshot: ScreenSnapshot;
    selectionGen?: number;
  }
): ScreenDelta | null {
  const fullTextBytes = Buffer.byteLength(meta.snapshot.text, 'utf8');
  if (fullTextBytes < MIN_TEXT_BYTES_FOR_DELTA || prevLines.length === 0 || nextLines.length === 0) {
    return null;
  }

  // Try direct diff (dropHead = 0) first
  let best = computeSpliceWithDropHead(prevLines, nextLines, 0);

  // If the first lines differ, probe whether the capture scrolled forward (dropHead > 0).
  // Look for prevLines[d] matching nextLines[0] for a bounded shift window.
  if (prevLines[0] !== nextLines[0] && prevLines.length > 2) {
    const firstNext = nextLines[0];
    const maxShift = Math.min(prevLines.length - 1, Math.max(64, Math.floor(prevLines.length / 2)));
    for (let shift = 1; shift <= maxShift; shift++) {
      if (prevLines[shift] !== firstNext) continue;
      // Verify at least one additional anchor line when available to avoid false empty-line shifts
      if (
        shift + 1 < prevLines.length &&
        1 < nextLines.length &&
        prevLines[shift + 1] !== nextLines[1]
      ) {
        continue;
      }
      const candidate = computeSpliceWithDropHead(prevLines, nextLines, shift);
      if (candidate.insertBytes < best.insertBytes) {
        best = candidate;
        if (candidate.insertBytes === 0) break;
      }
      // Once we find a strong multi-line anchor match, no need to scan further
      if (
        shift + 2 < prevLines.length &&
        2 < nextLines.length &&
        prevLines[shift + 2] === nextLines[2]
      ) {
        break;
      }
    }
  }

  // If inserting almost as much as a full snapshot, prefer a clean full snapshot
  if (best.insertBytes + 96 >= fullTextBytes * MAX_DELTA_RATIO) {
    return null;
  }

  return {
    epoch: meta.epoch,
    workspaceRef: meta.snapshot.workspaceRef,
    surfaceRef: meta.snapshot.surfaceRef,
    baseRev: meta.baseRev,
    rev: meta.rev,
    hash: meta.snapshot.hash,
    fetchedAt: meta.snapshot.fetchedAt,
    lines: meta.snapshot.lines,
    truncated: meta.snapshot.truncated,
    ...(meta.selectionGen !== undefined ? { selectionGen: meta.selectionGen } : {}),
    dropHead: best.dropHead,
    start: best.start,
    deleteCount: best.deleteCount,
    insertLines: best.insertLines,
    totalLines: nextLines.length,
  };
}

function computeSpliceWithDropHead(
  prevLines: string[],
  nextLines: string[],
  dropHead: number
): {
  dropHead: number;
  start: number;
  deleteCount: number;
  insertLines: string[];
  insertBytes: number;
} {
  const prevLen = prevLines.length - dropHead;
  const nextLen = nextLines.length;
  const minLen = Math.min(prevLen, nextLen);

  let prefix = 0;
  while (prefix < minLen && prevLines[dropHead + prefix] === nextLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLen - 1 - suffix]
  ) {
    suffix += 1;
  }

  const deleteCount = prevLen - prefix - suffix;
  const insertEnd = nextLen - suffix;
  const insertLines = insertEnd > prefix ? nextLines.slice(prefix, insertEnd) : [];
  let insertBytes = 0;
  for (let i = 0; i < insertLines.length; i++) {
    insertBytes += Buffer.byteLength(insertLines[i], 'utf8') + 3;
  }

  return {
    dropHead,
    start: prefix,
    deleteCount,
    insertLines,
    insertBytes,
  };
}

/**
 * Apply a ScreenDelta to a base line array, returning the new line array (or null if invalid).
 */
export function applyScreenDelta(prevLines: string[], delta: ScreenDelta): string[] | null {
  if (
    delta.dropHead < 0 ||
    delta.dropHead > prevLines.length ||
    delta.start < 0 ||
    delta.deleteCount < 0
  ) {
    return null;
  }
  const shifted = delta.dropHead > 0 ? prevLines.slice(delta.dropHead) : prevLines.slice();
  if (delta.start > shifted.length || delta.start + delta.deleteCount > shifted.length) {
    return null;
  }
  shifted.splice(delta.start, delta.deleteCount, ...delta.insertLines);
  if (shifted.length !== delta.totalLines) {
    return null;
  }
  return shifted;
}
