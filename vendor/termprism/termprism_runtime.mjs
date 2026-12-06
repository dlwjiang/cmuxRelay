/**
 * TermPrism Canonical Browser & Node Runtime (v2.1 / v3)
 *
 * Pure ES module (zero external dependencies) providing:
 *   1. Ordered SGR + 256-color / truecolor + non-SGR CSI / OSC-8 terminal parser (`parseAnsiLine`)
 *   2. Stateful VT100/PTY line-buffer preprocessor (`TerminalPtyBuffer`) for live byte streams
 *   3. LRU-cached pure-JS Byte-Fallback BPE (`ByteBPE`) bit-exact with Python `train_termprism_v3.py`
 *   4. Lossless oversized-line packet splitting (>479 tokens without silent suffix truncation or fake newlines)
 *   5. 6-head TermPrism IR decoder (`decodeLinePredictionsV2`) with structural lossless invariants
 *      + deterministic span extractor (`extractSpansDeterministic`)
 *   6. Unlimited-length sliding-window batch runner (`TermPrismEngineV2` / `TermPrismEngine`)
 *   7. Constant-time incremental streaming runner (`TermPrismStream`) bit-exact with batch oracle
 */

export const RUNTIME_VERSION = "3.0.0";

export const PAD_ID = 0;
export const UNK_ID = 1;
export const NL_ID = 2;
export const BYTE_OFFSET = 3;
export const MERGE_OFFSET = 259;

export const NL_OPS = ["KEEP_NL", "JOIN_SPACE", "JOIN_EMPTY"];
export const ROLES = [
  "blank",
  "prose",
  "thought",
  "tool_call",
  "log_entry",
  "http_log",
  "progress",
  "heartbeat",
  "warning",
  "error",
  "code_diff",
  "table",
  "prompt",
  "chrome",
];
export const ACTIONS = [
  "KEEP",
  "STRIP_CHROME",
  "LIFT_TS",
  "LIFT_SRC",
  "SPLIT_BEFORE",
  "SUPERSEDED",
];
export const ACT_KEEP = 0;
export const ACT_STRIP_CHROME = 1;
export const ACT_LIFT_TS = 2;
export const ACT_LIFT_SRC = 3;
export const ACT_SPLIT_BEFORE = 4;
export const ACT_SUPERSEDED = 5;

export const SPAN_TYPES = [
  "id",
  "path",
  "url",
  "cmd",
  "flag",
  "metric",
  "symbol",
  "status_ok",
  "status_err",
  "mention",
];
export const BIO_TAGS = ["O", ...SPAN_TYPES.flatMap((t) => [`B-${t}`, `I-${t}`])];

// Matches SGR CSI, non-SGR CSI (e.g. \x1b[2K, \x1b[?25l, \x1b[1A), OSC (e.g. \x1b]8;;url\x07 or ST), and 2-byte ESC
const TERM_ESC_RE = /\x1b(?:\[([0-9;:<=>?]*)([@A-Za-z~])|\](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)?|[()][0-9A-Za-z]|[=>c78DEHM])/g;
const UTF8_ENCODER = new TextEncoder();

const TONE_NAMES = [null, "red", "green", "yellow", "blue", "magenta", "cyan"];

function classifyRgbColor(r, g, b) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  if (mx - mn < 28) {
    return { fgRed: 0, fgYellow: 0, fgGc: 0, tone: 0, dimGray: mx >= 55 && mx <= 170 ? 1 : 0 };
  }
  if (r >= 150 && g < 115 && b < 115) return { fgRed: 1, fgYellow: 0, fgGc: 0, tone: 1, dimGray: 0 };
  if (r >= 150 && g >= 120 && b < 115) return { fgRed: 0, fgYellow: 1, fgGc: 0, tone: 3, dimGray: 0 };
  if (g >= 135 && r < 130 && b < 145) return { fgRed: 0, fgYellow: 0, fgGc: 1, tone: 2, dimGray: 0 };
  // Distinguish blue / magenta / cyan for display while keeping neural fgGc = -1 unchanged
  let tone = 4;
  if (g >= 130 && b >= 130 && r < 130) tone = 6; // cyan
  else if (r >= 130 && b >= 130 && g < 120) tone = 5; // magenta
  else if (g >= 130 && r >= 130 && b < 120) tone = 3; // warm yellow
  else if (r >= 130 && g < 120 && b < 120) tone = 1; // dark red
  else if (g >= 120 && r < 120 && b < 120) tone = 2; // dark green
  return { fgRed: 0, fgYellow: 0, fgGc: -1, tone, dimGray: 0 };
}

function classify256Color(idx) {
  if (idx < 0 || idx > 255) return { fgRed: 0, fgYellow: 0, fgGc: 0, tone: 0, dimGray: 0 };
  if (idx === 1 || idx === 9) return { fgRed: 1, fgYellow: 0, fgGc: 0, tone: 1, dimGray: 0 };
  if (idx === 3 || idx === 11) return { fgRed: 0, fgYellow: 1, fgGc: 0, tone: 3, dimGray: 0 };
  if (idx === 2 || idx === 10) return { fgRed: 0, fgYellow: 0, fgGc: 1, tone: 2, dimGray: 0 };
  if (idx === 4 || idx === 12) return { fgRed: 0, fgYellow: 0, fgGc: -1, tone: 4, dimGray: 0 };
  if (idx === 5 || idx === 13) return { fgRed: 0, fgYellow: 0, fgGc: -1, tone: 5, dimGray: 0 };
  if (idx === 6 || idx === 14) return { fgRed: 0, fgYellow: 0, fgGc: -1, tone: 6, dimGray: 0 };
  if (idx === 8) return { fgRed: 0, fgYellow: 0, fgGc: 0, tone: 0, dimGray: 1 };
  if (idx < 16) return { fgRed: 0, fgYellow: 0, fgGc: 0, tone: 0, dimGray: 0 };
  if (idx >= 232) {
    return { fgRed: 0, fgYellow: 0, fgGc: 0, tone: 0, dimGray: idx >= 237 && idx <= 248 ? 1 : 0 };
  }
  const c = idx - 16;
  const lv = [0, 95, 135, 175, 215, 255];
  const r = lv[Math.floor(c / 36)];
  const g = lv[Math.floor((c % 36) / 6)];
  const b = lv[c % 6];
  return classifyRgbColor(r, g, b);
}

function packDisplayStyle(state) {
  const tone = state.tone || 0;
  const bold = state.bd === 1 ? 8 : 0;
  const dim = state.bd === -1 || state.dimGray ? 16 : 0;
  return tone | bold | dim;
}

function encodeAnsiStyleRuns(codes) {
  if (!codes || codes.length === 0) return [];
  const runs = [];
  let i = 0;
  const n = codes.length;
  while (i < n) {
    const code = codes[i] || 0;
    if (code === 0) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < n && (codes[j] || 0) === code) j++;
    const toneIdx = code & 7;
    const run = { start: i, end: j };
    if (toneIdx > 0 && TONE_NAMES[toneIdx]) run.tone = TONE_NAMES[toneIdx];
    if (code & 8) run.bold = true;
    if (code & 16) run.dim = true;
    runs.push(run);
    i = j;
  }
  return runs;
}

function applySgrSequence(paramStr, state) {
  const rawParts = paramStr.length === 0 ? ["0"] : paramStr.split(";");
  const codes = rawParts.map((s) => (s.length === 0 ? 0 : parseInt(s, 10)));

  for (let i = 0; i < codes.length; i++) {
    const c = Number.isNaN(codes[i]) ? 0 : codes[i];
    if (c === 0) {
      state.fgRed = 0;
      state.fgYellow = 0;
      state.fgGc = 0;
      state.bd = 0;
      state.tone = 0;
      state.dimGray = 0;
    } else if (c === 38) {
      // Extended foreground color: consume operand arguments together!
      if (i + 2 < codes.length && codes[i + 1] === 5) {
        const mapped = classify256Color(codes[i + 2]);
        state.fgRed = mapped.fgRed;
        state.fgYellow = mapped.fgYellow;
        state.fgGc = mapped.fgGc;
        state.tone = mapped.tone;
        state.dimGray = mapped.dimGray;
        i += 2;
      } else if (i + 4 < codes.length && codes[i + 1] === 2) {
        const mapped = classifyRgbColor(codes[i + 2], codes[i + 3], codes[i + 4]);
        state.fgRed = mapped.fgRed;
        state.fgYellow = mapped.fgYellow;
        state.fgGc = mapped.fgGc;
        state.tone = mapped.tone;
        state.dimGray = mapped.dimGray;
        i += 4;
      }
    } else if (c === 48) {
      // Extended background color: consume operands without touching fg flags!
      if (i + 2 < codes.length && codes[i + 1] === 5) {
        i += 2;
      } else if (i + 4 < codes.length && codes[i + 1] === 2) {
        i += 4;
      }
    } else if (c === 31 || c === 91) {
      state.fgRed = 1;
      state.fgYellow = 0;
      state.fgGc = 0;
      state.tone = 1;
      state.dimGray = 0;
    } else if (c === 33 || c === 93) {
      state.fgRed = 0;
      state.fgYellow = 1;
      state.fgGc = 0;
      state.tone = 3;
      state.dimGray = 0;
    } else if (c === 32 || c === 92) {
      state.fgRed = 0;
      state.fgYellow = 0;
      state.fgGc = 1;
      state.tone = 2;
      state.dimGray = 0;
    } else if (c === 34 || c === 94) {
      state.fgRed = 0;
      state.fgYellow = 0;
      state.fgGc = -1;
      state.tone = 4;
      state.dimGray = 0;
    } else if (c === 35 || c === 95) {
      state.fgRed = 0;
      state.fgYellow = 0;
      state.fgGc = -1;
      state.tone = 5;
      state.dimGray = 0;
    } else if (c === 36 || c === 96) {
      state.fgRed = 0;
      state.fgYellow = 0;
      state.fgGc = -1;
      state.tone = 6;
      state.dimGray = 0;
    } else if (c === 90) {
      state.tone = 0;
      state.dimGray = 1;
    } else if (c === 30 || c === 37 || c === 97) {
      state.tone = 0;
      state.dimGray = 0;
    } else if (c === 1 || c === 7) {
      state.bd = 1;
    } else if (c === 2) {
      state.bd = -1;
    } else if (c === 22) {
      state.bd = 0;
    } else if (c === 39) {
      state.fgRed = 0;
      state.fgYellow = 0;
      state.fgGc = 0;
      state.tone = 0;
      state.dimGray = 0;
    }
  }
}

/**
 * Parse a single terminal line with ordered SGR + 256/truecolor + non-SGR CSI + OSC-8 stripping,
 * and safe VT100 lone-CR overwrite handling (`ABCDE\rXY` -> `XYCDE`, `ABCDE\r\x1b[KXY` -> `XY`).
 * Bit-exact mirror of Python `parse_ansi_line` in TermPrism v3 (and backwards-compatible with v2).
 */
export function parseAnsiLine(ansiLine, initState = null) {
  const hasAnsiAnywhere = ansiLine.includes("\x1b[") || ansiLine.includes("\x1b]") ? 1 : 0;
  const state = initState
    ? {
        fgRed: initState.fgRed,
        fgYellow: initState.fgYellow,
        fgGc: initState.fgGc,
        bd: initState.bd,
        tone: initState.tone || 0,
        dimGray: initState.dimGray || 0,
      }
    : { fgRed: 0, fgYellow: 0, fgGc: 0, bd: 0, tone: 0, dimGray: 0 };

  const chars = [];
  const styles = [];
  const styleCodes = [];
  let col = 0;
  let crOverwrites = 0;

  const writeText = (seg) => {
    for (const ch of seg) {
      if (ch === "\r") {
        if (col > 0) crOverwrites++;
        col = 0;
        continue;
      }
      if (ch === "\b") {
        if (col > 0) col--;
        continue;
      }
      const st = [hasAnsiAnywhere, state.fgRed, state.fgYellow, state.fgGc, state.bd];
      const sc = packDisplayStyle(state);
      if (col < chars.length) {
        chars[col] = ch;
        styles[col] = st;
        styleCodes[col] = sc;
      } else {
        while (chars.length < col) {
          chars.push(" ");
          styles.push([hasAnsiAnywhere, 0, 0, 0, 0]);
          styleCodes.push(0);
        }
        chars.push(ch);
        styles.push(st);
        styleCodes.push(sc);
      }
      col++;
    }
  };

  let pos = 0;
  TERM_ESC_RE.lastIndex = 0;
  let m;
  while ((m = TERM_ESC_RE.exec(ansiLine)) !== null) {
    if (m.index > pos) writeText(ansiLine.slice(pos, m.index));
    const csiParams = m[1];
    const csiFinal = m[2];
    if (csiFinal === "m") {
      applySgrSequence(csiParams || "", state);
    } else if (csiFinal === "K") {
      // Erase in Line (EL): 0/empty = cursor to EOL, 1 = BOL to cursor, 2 = whole line
      const mode = csiParams === "" || csiParams === undefined ? 0 : parseInt(csiParams, 10) || 0;
      if (mode === 0) {
        chars.length = Math.min(chars.length, col);
        styles.length = Math.min(styles.length, col);
        styleCodes.length = Math.min(styleCodes.length, col);
      } else if (mode === 2) {
        chars.length = 0;
        styles.length = 0;
        styleCodes.length = 0;
        col = 0;
      } else if (mode === 1) {
        for (let k = 0; k < Math.min(col, chars.length); k++) {
          chars[k] = " ";
          styles[k] = [hasAnsiAnywhere, 0, 0, 0, 0];
          styleCodes[k] = 0;
        }
      }
    } else if (csiFinal === "G") {
      const target = Math.max(1, parseInt(csiParams || "1", 10) || 1) - 1;
      col = target;
    } else if (csiFinal === "C") {
      const n = Math.max(1, parseInt(csiParams || "1", 10) || 1);
      col += n;
    } else if (csiFinal === "D") {
      const n = Math.max(1, parseInt(csiParams || "1", 10) || 1);
      col = Math.max(0, col - n);
    }
    // All other non-SGR CSIs (e.g. ?25l, 1A) and OSC sequences (e.g. OSC-8 hyperlinks) are stripped cleanly
    pos = m.index + m[0].length;
  }

  if (pos < ansiLine.length) writeText(ansiLine.slice(pos));

  return {
    plain: chars.join(""),
    plainChars: chars,
    styles,
    styleCodes,
    crOverwrites,
    endState: { ...state },
  };
}

/**
 * Stateful VT100/PTY stream buffer for live byte/chunk streams (`inputMode: "pty"`).
 * Handles:
 *   - Split CRLF, split CSI/OSC escapes across arbitrary chunk boundaries
 *   - SGR style carry across lines and chunks
 *   - True VT100 `\r` overwrite semantics (`ABCDE\rXY` -> `XYCDE`), `\x1b[K`/`\x1b[2K`, `\x1b[nA` cursor-up
 *   - Exact `dirtyFromLine` tracking for incremental `TermPrismStream` invalidation
 */
export class TerminalPtyBuffer {
  constructor() {
    this.reset();
  }

  reset() {
    this.rows = [{ chars: [], styles: [], styleCodes: [], hasAnsi: 0, crOverwrites: 0 }];
    this.row = 0;
    this.col = 0;
    this.sgr = { fgRed: 0, fgYellow: 0, fgGc: 0, bd: 0, tone: 0, dimGray: 0 };
    this.pendingEsc = "";
    this.pendingCr = false;
    this.dirtyFromLine = 0;
  }

  _markDirty(r) {
    if (r < this.dirtyFromLine) this.dirtyFromLine = r;
  }

  _ensureRow(r) {
    while (this.rows.length <= r) {
      this.rows.push({ chars: [], styles: [], styleCodes: [], hasAnsi: 0, crOverwrites: 0 });
    }
    return this.rows[r];
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return this.dirtyFromLine;
    let data = this.pendingEsc + chunk;
    this.pendingEsc = "";

    // Hold trailing incomplete ESC / CSI / OSC sequence until next chunk arrives
    const lastEsc = data.lastIndexOf("\x1b");
    if (lastEsc !== -1) {
      const tail = data.slice(lastEsc);
      const isComplete =
        /^\x1b\[[0-9;:<=>?]*[@A-Za-z~]/.test(tail) ||
        /^\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)/.test(tail) ||
        /^\x1b[()][0-9A-Za-z]/.test(tail) ||
        /^\x1b[=>c78DEHM]/.test(tail);
      if (!isComplete && tail.length < 256) {
        this.pendingEsc = tail;
        data = data.slice(0, lastEsc);
      }
    }

    let i = 0;
    const n = data.length;
    while (i < n) {
      const ch = data[i];
      if (this.pendingCr) {
        this.pendingCr = false;
        if (ch === "\n") {
          // CRLF split across chunks: newline!
          this.row++;
          this.col = 0;
          this._ensureRow(this.row);
          this._markDirty(this.row);
          i++;
          continue;
        } else {
          // Standalone CR: return cursor to col 0 without erasing
          const cur = this._ensureRow(this.row);
          if (this.col > 0) cur.crOverwrites++;
          this.col = 0;
          this._markDirty(this.row);
        }
      }

      if (ch === "\x1b") {
        TERM_ESC_RE.lastIndex = i;
        const m = TERM_ESC_RE.exec(data);
        if (m && m.index === i) {
          const cur = this._ensureRow(this.row);
          cur.hasAnsi = 1;
          const params = m[1];
          const final = m[2];
          if (final === "m") {
            applySgrSequence(params || "", this.sgr);
          } else if (final === "K") {
            const mode = params === "" || params === undefined ? 0 : parseInt(params, 10) || 0;
            if (mode === 0) {
              cur.chars.length = Math.min(cur.chars.length, this.col);
              cur.styles.length = Math.min(cur.styles.length, this.col);
              cur.styleCodes.length = Math.min(cur.styleCodes.length, this.col);
            } else if (mode === 2) {
              cur.chars.length = 0;
              cur.styles.length = 0;
              cur.styleCodes.length = 0;
              this.col = 0;
            } else if (mode === 1) {
              for (let k = 0; k < Math.min(this.col, cur.chars.length); k++) {
                cur.chars[k] = " ";
                cur.styles[k] = [1, 0, 0, 0, 0];
                cur.styleCodes[k] = 0;
              }
            }
            this._markDirty(this.row);
          } else if (final === "A") {
            const up = Math.max(1, parseInt(params || "1", 10) || 1);
            this.row = Math.max(0, this.row - up);
            this._markDirty(this.row);
          } else if (final === "B") {
            const dn = Math.max(1, parseInt(params || "1", 10) || 1);
            this.row += dn;
            this._ensureRow(this.row);
            this._markDirty(this.row);
          } else if (final === "G") {
            this.col = Math.max(1, parseInt(params || "1", 10) || 1) - 1;
          } else if (final === "C") {
            this.col += Math.max(1, parseInt(params || "1", 10) || 1);
          } else if (final === "D") {
            this.col = Math.max(0, this.col - Math.max(1, parseInt(params || "1", 10) || 1));
          }
          i = m.index + m[0].length;
          continue;
        }
        i++;
        continue;
      }

      if (ch === "\r") {
        if (i + 1 < n && data[i + 1] === "\n") {
          this.row++;
          this.col = 0;
          this._ensureRow(this.row);
          this._markDirty(this.row);
          i += 2;
        } else if (i + 1 === n) {
          this.pendingCr = true;
          i++;
        } else {
          const cur = this._ensureRow(this.row);
          if (this.col > 0) cur.crOverwrites++;
          this.col = 0;
          this._markDirty(this.row);
          i++;
        }
        continue;
      }

      if (ch === "\n") {
        this.row++;
        this.col = 0;
        this._ensureRow(this.row);
        this._markDirty(this.row);
        i++;
        continue;
      }

      if (ch === "\b") {
        if (this.col > 0) this.col--;
        i++;
        continue;
      }

      // Handle Unicode surrogate pairs cleanly as single codepoints
      const cp = data.codePointAt(i);
      const glyph = String.fromCodePoint(cp);
      i += glyph.length;

      const cur = this._ensureRow(this.row);
      const st = [cur.hasAnsi, this.sgr.fgRed, this.sgr.fgYellow, this.sgr.fgGc, this.sgr.bd];
      const sc = packDisplayStyle(this.sgr);
      if (this.col < cur.chars.length) {
        cur.chars[this.col] = glyph;
        cur.styles[this.col] = st;
        cur.styleCodes[this.col] = sc;
      } else {
        while (cur.chars.length < this.col) {
          cur.chars.push(" ");
          cur.styles.push([cur.hasAnsi, 0, 0, 0, 0]);
          cur.styleCodes.push(0);
        }
        cur.chars.push(glyph);
        cur.styles.push(st);
        cur.styleCodes.push(sc);
      }
      this.col++;
      this._markDirty(this.row);
    }

    return this.dirtyFromLine;
  }

  flushPendingCr() {
    if (this.pendingCr) {
      this.pendingCr = false;
      const cur = this._ensureRow(this.row);
      if (this.col > 0) cur.crOverwrites++;
      this.col = 0;
      this._markDirty(this.row);
    }
  }

  getParsedLines() {
    return this.rows.map((r) => ({
      plain: r.chars.join(""),
      plainChars: r.chars,
      styles: r.styles,
      styleCodes: r.styleCodes,
      crOverwrites: r.crOverwrites,
    }));
  }

  consumeDirtyFrom() {
    const d = this.dirtyFromLine;
    this.dirtyFromLine = this.rows.length;
    return d;
  }
}

/**
 * Pure-JS Byte-Fallback BPE matching Python `ByteBPE` bit-for-bit, with bounded LRU line cache.
 */
export class ByteBPE {
  constructor(tokenizerJson, { maxCacheEntries = 4096 } = {}) {
    this.merges = tokenizerJson.merges || [];
    this.vocabSize = MERGE_OFFSET + this.merges.length;
    this.mergeRank = new Map();
    this.pairToId = new Map();
    for (let i = 0; i < this.merges.length; i++) {
      const [a, b] = this.merges[i];
      const key = (a << 16) | b;
      this.mergeRank.set(key, i);
      this.pairToId.set(key, MERGE_OFFSET + i);
    }
    this.maxCacheEntries = maxCacheEntries;
    this._cache = new Map();
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  clearCache() {
    this._cache.clear();
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  encodeLineWithOffsets(plainChars, plainStr = null) {
    if (plainChars.length === 0) return [];
    const key = plainStr !== null ? plainStr : plainChars.join("");
    if (this.maxCacheEntries > 0 && key.length <= 2048) {
      const cached = this._cache.get(key);
      if (cached !== undefined) {
        this.cacheHits++;
        // Refresh LRU order
        this._cache.delete(key);
        this._cache.set(key, cached);
        return cached;
      }
      this.cacheMisses++;
    }

    let toks = [];
    let starts = [];
    let ends = [];
    for (let ci = 0; ci < plainChars.length; ci++) {
      const bytes = UTF8_ENCODER.encode(plainChars[ci]);
      for (let bi = 0; bi < bytes.length; bi++) {
        toks.push(BYTE_OFFSET + bytes[bi]);
        starts.push(ci);
        ends.push(ci + 1);
      }
    }

    const rank = this.mergeRank;
    const p2id = this.pairToId;

    while (toks.length >= 2) {
      let bestR = 1e9;
      let bestKey = -1;
      let bestA = -1;
      let bestB = -1;
      for (let i = 0; i < toks.length - 1; i++) {
        const a = toks[i];
        const b = toks[i + 1];
        const k = (a << 16) | b;
        const r = rank.get(k);
        if (r !== undefined && r < bestR) {
          bestR = r;
          bestKey = k;
          bestA = a;
          bestB = b;
        }
      }
      if (bestKey === -1) break;
      const nid = p2id.get(bestKey);
      const nt = [];
      const ns = [];
      const ne = [];
      let i = 0;
      const n = toks.length;
      while (i < n) {
        if (i + 1 < n && toks[i] === bestA && toks[i + 1] === bestB) {
          nt.push(nid);
          ns.push(starts[i]);
          ne.push(ends[i + 1]);
          i += 2;
        } else {
          nt.push(toks[i]);
          ns.push(starts[i]);
          ne.push(ends[i]);
          i += 1;
        }
      }
      toks = nt;
      starts = ns;
      ends = ne;
    }

    const out = new Array(toks.length);
    for (let i = 0; i < toks.length; i++) {
      out[i] = [toks[i], starts[i], ends[i]];
    }

    if (this.maxCacheEntries > 0 && key.length <= 2048) {
      if (this._cache.size >= this.maxCacheEntries) {
        const oldest = this._cache.keys().next().value;
        this._cache.delete(oldest);
      }
      this._cache.set(key, out);
    }
    return out;
  }
}

/**
 * Single-window encoder (exact bit-for-bit match with Python `encode_document`).
 */
export function encodeDocument(
  tokenizer,
  ansiLines,
  { paneWidth = null, dropAnsi = false, dropWidth = false, maxTokens = 1024, carryAnsi = false } = {}
) {
  const hasWidth = paneWidth !== null && paneWidth > 0 && !dropWidth ? 1.0 : 0.0;
  const wRef = hasWidth ? Number(paneWidth) : 80.0;

  const tokenIds = [];
  const auxFeats = [];
  const tokLineIdx = [];
  const tokCharSpan = [];
  const nlPositions = [];
  const plainLines = [];
  const plainCharArrays = [];

  let sgrState = null;
  for (let li = 0; li < ansiLines.length; li++) {
    const parsed = parseAnsiLine(ansiLines[li], carryAnsi ? sgrState : null);
    if (carryAnsi) sgrState = parsed.endState;
    const { plain, plainChars, styles } = parsed;
    plainLines.push(plain);
    plainCharArrays.push(plainChars);
    const lineLen = plainChars.length;
    let indent = 0;
    while (indent < lineLen && plainChars[indent] === " ") indent++;
    const indentRatio = Math.min(indent / 16.0, 2.0);
    const lenRatio = Math.min(lineLen / wRef, 2.0);
    const enc = tokenizer.encodeLineWithOffsets(plainChars, plain);

    if (tokenIds.length + enc.length + 1 > maxTokens) {
      break;
    }

    for (let ti = 0; ti < enc.length; ti++) {
      const [tid, c0, c1] = enc[ti];
      const st = dropAnsi || c0 >= styles.length ? [0, 0, 0, 0, 0] : styles[c0];
      tokenIds.push(tid);
      auxFeats.push([
        Math.min(c0 / wRef, 2.0),
        Math.min(c1 / wRef, 2.0),
        lenRatio,
        hasWidth,
        indentRatio,
        ti === 0 ? 1.0 : 0.0,
        0.0,
        st[0],
        st[1],
        st[2],
        st[3],
        st[4],
      ]);
      tokLineIdx.push(li);
      tokCharSpan.push([c0, c1]);
    }

    const lastSt =
      dropAnsi || styles.length === 0 ? [0, 0, 0, 0, 0] : styles[styles.length - 1];
    nlPositions.push([tokenIds.length, li]);
    tokenIds.push(NL_ID);
    auxFeats.push([
      lenRatio,
      lenRatio,
      lenRatio,
      hasWidth,
      indentRatio,
      enc.length === 0 ? 1.0 : 0.0,
      1.0,
      lastSt[0],
      lastSt[1],
      lastSt[2],
      lastSt[3],
      lastSt[4],
    ]);
    tokLineIdx.push(li);
    tokCharSpan.push([lineLen, lineLen]);
  }

  return {
    tokenIds,
    auxFeats,
    tokLineIdx,
    tokCharSpan,
    nlPositions,
    plainLines,
    plainCharArrays,
  };
}

/**
 * Encode one parsed line into 1+ packets (splitting oversized single lines > `maxLineTokens - 1`
 * into internal continuation packets with exact character offsets so zero characters are clipped
 * and no spurious newline is manufactured).
 */
export function encodeParsedLineToPackets(
  tokenizer,
  parsed,
  lineIdx,
  { paneWidth = null, dropAnsi = false, dropWidth = false, maxLineTokens = 480 } = {}
) {
  const hasWidth = paneWidth !== null && paneWidth > 0 && !dropWidth ? 1.0 : 0.0;
  const wRef = hasWidth ? Number(paneWidth) : 80.0;
  const { plain, plainChars, styles, styleCodes = null, crOverwrites = 0 } = parsed;
  const lineStyleCodes = dropAnsi ? null : styleCodes;
  const lineLen = plainChars.length;
  let indent = 0;
  while (indent < lineLen && plainChars[indent] === " ") indent++;
  const indentRatio = Math.min(indent / 16.0, 2.0);
  const lenRatio = Math.min(lineLen / wRef, 2.0);

  const enc = tokenizer.encodeLineWithOffsets(plainChars, plain);
  const maxContent = Math.max(16, maxLineTokens - 1);
  const packets = [];

  if (enc.length === 0) {
    packets.push({
      lineIdx,
      chunkIdx: 0,
      isFinalChunk: true,
      plain,
      plainChars,
      charStyleCodes: lineStyleCodes,
      crOverwrites,
      tokenIds: [NL_ID],
      auxFeats: [[lenRatio, lenRatio, lenRatio, hasWidth, indentRatio, 1.0, 1.0, 0, 0, 0, 0, 0]],
      charSpans: [[0, 0]],
    });
    return packets;
  }

  let chunkIdx = 0;
  for (let start = 0; start < enc.length; start += maxContent) {
    const end = Math.min(enc.length, start + maxContent);
    const isFinalChunk = end === enc.length;
    const tokenIds = [];
    const auxFeats = [];
    const charSpans = [];

    for (let ti = start; ti < end; ti++) {
      const [tid, c0, c1] = enc[ti];
      const st = dropAnsi || c0 >= styles.length ? [0, 0, 0, 0, 0] : styles[c0];
      tokenIds.push(tid);
      auxFeats.push([
        Math.min(c0 / wRef, 2.0),
        Math.min(c1 / wRef, 2.0),
        lenRatio,
        hasWidth,
        indentRatio,
        ti === 0 ? 1.0 : 0.0,
        0.0,
        st[0],
        st[1],
        st[2],
        st[3],
        st[4],
      ]);
      charSpans.push([c0, c1]);
    }

    if (isFinalChunk) {
      const lastSt =
        dropAnsi || styles.length === 0 ? [0, 0, 0, 0, 0] : styles[styles.length - 1];
      tokenIds.push(NL_ID);
      auxFeats.push([
        lenRatio,
        lenRatio,
        lenRatio,
        hasWidth,
        indentRatio,
        0.0,
        1.0,
        lastSt[0],
        lastSt[1],
        lastSt[2],
        lastSt[3],
        lastSt[4],
      ]);
      charSpans.push([lineLen, lineLen]);
    }

    packets.push({
      lineIdx,
      chunkIdx,
      isFinalChunk,
      plain,
      plainChars,
      charStyleCodes: lineStyleCodes,
      crOverwrites,
      tokenIds,
      auxFeats,
      charSpans,
    });
    chunkIdx++;
  }
  return packets;
}

/**
 * Pre-encode ALL lines (unlimited length, including oversized single lines >479 tokens)
 * into per-line (or per-line-chunk) packets for sliding-window chunking.
 */
export function encodeAllLines(
  tokenizer,
  ansiLines,
  { paneWidth = null, dropAnsi = false, dropWidth = false, maxLineTokens = 480, carryAnsi = false } = {}
) {
  const packets = [];
  let sgrState = null;
  for (let li = 0; li < ansiLines.length; li++) {
    const parsed = parseAnsiLine(ansiLines[li], carryAnsi ? sgrState : null);
    if (carryAnsi) sgrState = parsed.endState;
    const linePkts = encodeParsedLineToPackets(tokenizer, parsed, li, {
      paneWidth,
      dropAnsi,
      dropWidth,
      maxLineTokens,
    });
    for (const p of linePkts) packets.push(p);
  }
  return packets;
}

function argmaxSlice(arr, offset, len) {
  let bestIdx = 0;
  let bestVal = arr[offset];
  for (let i = 1; i < len; i++) {
    const v = arr[offset + i];
    if (v > bestVal) {
      bestVal = v;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Parse structured progress metadata (label, pct, cur, total, rate, eta) for native mobile widget.
 */
export function parseProgressMeta(text) {
  const mTqdm = /^(.*?):\s*(\d{1,3})%\|[^|]*\|\s*([^\[\n]*?)(?:\s*\[([^\]]+)\])?\s*$/.exec(text);
  if (mTqdm) {
    const pct = Math.max(0, Math.min(100, parseInt(mTqdm[2], 10)));
    const frac = (mTqdm[3] || "").trim();
    const bracket = (mTqdm[4] || "").trim();
    let rate = null;
    let eta = null;
    if (bracket) {
      const parts = bracket.split(",").map((s) => s.trim());
      if (parts[0]) eta = parts[0];
      if (parts[1]) rate = parts[1];
    }
    return { label: mTqdm[1].trim(), pct, frac: frac || null, rate, eta, kind: "tqdm" };
  }
  const mBr = /^\s*([A-Za-z][A-Za-z0-9 _.-]{1,28})\s*\[([=>#\-\s]+)\]\s*(.*)$/.exec(text);
  if (mBr) {
    const bar = mBr[2];
    const filled = (bar.match(/[=>#]/g) || []).length;
    let pct = Math.round((100 * filled) / Math.max(1, bar.length));
    const tail = mBr[3].trim();
    const mFrac = /(\d+(?:\.\d+)?)\s*(?:MB|GB|kB|B)?\s*\/\s*(\d+(?:\.\d+)?)/.exec(tail);
    if (mFrac && parseFloat(mFrac[2]) > 0) {
      pct = Math.max(0, Math.min(100, Math.round((100 * parseFloat(mFrac[1])) / parseFloat(mFrac[2]))));
    }
    return { label: mBr[1].trim(), pct, frac: tail || null, rate: null, eta: null, kind: "bracket" };
  }
  const mPct = /(\d{1,3})%/.exec(text);
  if (mPct) {
    return {
      label: text.slice(0, mPct.index).replace(/[:\s]+$/, "").trim() || "Progress",
      pct: Math.max(0, Math.min(100, parseInt(mPct[1], 10))),
      frac: null,
      rate: null,
      eta: null,
      kind: "generic",
    };
  }
  return null;
}

// Ordered deterministic inline span rules (runs on already-unwrapped/cleaned text in <0.3 ms)
const DET_SPAN_PATTERNS = [
  ["url", /https?:\/\/[^\s"'<>()\[\],;`]+/g],
  ["cmd", /`[^`\n]{1,78}`/g],
  [
    "path",
    /(?:(?:\.{1,2}|~)?\/[A-Za-z0-9._\-/~:@]+|(?:src|tests|dist|experiments|apps|packages|node_modules|\.venv)\/[A-Za-z0-9._\-/~:@]+|[A-Za-z0-9_.\-]+\.[A-Za-z0-9_.\-]+\/[A-Za-z0-9._\-/:@]+)(?::\d+(?::\d+)?)?/g,
  ],
  [
    "id",
    /\b(?:EXP-\d+(?:-[a-z0-9]+)*|IDEA-\d+|LESSON-\d+|run-\d{8}T\d{6}Z[\w\-]*|ap-[A-Za-z0-9]{8,}|sha-[0-9a-f]{6,}|task-\d+|E\d{4}|shard_\d+|PR-\d+)\b/g,
  ],
  [
    "status_err",
    /\b(?:503 Service Unavailable|502 Bad Gateway|504 Gateway Timeout|500 Internal Server Error|404 Not Found|403 Forbidden|FAILED|FAIL|CrashLoopBackOff|OOMKilled)\b/g,
  ],
  [
    "status_ok",
    /\b(?:200 OK|201 Created|READY|DONE|PASSED|Running)\b/g,
  ],
  [
    "metric",
    /\b\d[\d,]*(?:\.\d+)?\s?(?:ms|us|ns|s\/it|it\/s|tok\/s|MB\/s|GB\/s|MB|GB|kB|KB|MiB|GiB|%|CU|s)\b|\b\d+(?:\.\d+)?(?:MB|GB|kB|KB)?\/\d+(?:\.\d+)?(?:MB|GB|kB|KB)?\b/g,
  ],
  ["flag", /(?<=^|[\s([{"'])--?[A-Za-z][A-Za-z0-9_=-]*/g],
  ["mention", /(?<=^|[\s([{"',:;])@[A-Za-z][A-Za-z0-9_-]{1,}/g],
];

/**
 * Pure deterministic inline span extractor on unwrapped/cleaned block text (codepoint-indexed).
 * Zero neural BIO dependency, <0.3 ms, exact token boundaries.
 */
export function extractSpansDeterministic(text) {
  if (!text) return [];
  // Build UTF-16 index -> codepoint index lookup for astral-safe offsets
  const chars = Array.from(text);
  const u16ToCp = new Int32Array(text.length + 1);
  let u16 = 0;
  for (let cp = 0; cp < chars.length; cp++) {
    const len = chars[cp].length;
    for (let k = 0; k < len; k++) u16ToCp[u16 + k] = cp;
    u16 += len;
  }
  u16ToCp[text.length] = chars.length;

  const candidates = [];
  for (const [type, re] of DET_SPAN_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      let s16 = m.index;
      let e16 = m.index + m[0].length;
      if (type === "url" || type === "path") {
        while (e16 > s16 && /[.,:;!?)}\]]/.test(text[e16 - 1])) e16--;
      }
      if (e16 <= s16) continue;
      const seg = text.slice(s16, e16);
      if (type === "path" && (seg.includes("://") || !/[A-Za-z0-9]{2,}/.test(seg))) continue;
      candidates.push({
        type,
        start: u16ToCp[s16],
        end: u16ToCp[e16],
        text: seg,
      });
    }
  }

  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const spans = [];
  let prevEnd = 0;
  for (const sp of candidates) {
    if (sp.start < prevEnd) continue;
    spans.push(sp);
    prevEnd = sp.end;
  }
  return spans;
}

export function extractSpans(chars, bios) {
  const raw = [];
  let curType = null;
  let start = 0;

  for (let i = 0; i < chars.length; i++) {
    const tag = BIO_TAGS[bios[i]] || "O";
    if (tag === "O") {
      if (curType) {
        raw.push({ type: curType, start, end: i });
        curType = null;
      }
    } else {
      const type = tag.slice(2);
      if (curType === type) continue;
      if (curType) raw.push({ type: curType, start, end: i });
      curType = type;
      start = i;
    }
  }
  if (curType) raw.push({ type: curType, start, end: chars.length });

  const backtickPairs = [];
  let btOpen = -1;
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "`") {
      if (btOpen === -1) btOpen = i;
      else {
        if (i - btOpen >= 2 && i - btOpen <= 84) {
          backtickPairs.push([btOpen, i + 1]);
        }
        btOpen = -1;
      }
    } else if (chars[i] === "\n") {
      btOpen = -1;
    }
  }

  const candidates = [];
  const N = chars.length;
  const UNIT_ATTACH_RE = /^(?:ms|us|ns|s|B|KB|kB|MB|GB|TB|MiB|GiB|%|CU|it\/s|s\/it|tok\/s|fps|Hz|MHz|GHz|x|×)(?=$|[\s,.;:)\]}])/;

  for (const sp of raw) {
    let s = sp.start;
    let e = sp.end;
    while (s < e && /\s/.test(chars[s])) s++;
    while (e > s && /\s/.test(chars[e - 1])) e--;
    if (e <= s) continue;

    if (sp.type === "cmd") {
      const bt = backtickPairs.find(([b0, b1]) => s < b1 && e > b0);
      if (bt) {
        s = bt[0];
        e = bt[1];
      } else {
        while (s > 0 && /[A-Za-z0-9_./:-]/.test(chars[s - 1])) s--;
        while (e < N && /[A-Za-z0-9_./:-]/.test(chars[e])) e++;
      }
      const text = chars.slice(s, e).join("");
      if (text.length < 2 || !/[A-Za-z0-9]/.test(text)) continue;
      candidates.push({ type: "cmd", start: s, end: e, text });
    } else if (sp.type === "url") {
      while (s > 0 && !/[\s"'<>()\[\],;`]/.test(chars[s - 1])) s--;
      while (e < N && !/[\s"'<>()\[\],;`]/.test(chars[e])) e++;
      while (e > s && /[.,:;!?)}\]]/.test(chars[e - 1])) e--;
      const text = chars.slice(s, e).join("");
      if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S{3,}/.test(text)) continue;
      candidates.push({ type: "url", start: s, end: e, text });
    } else if (sp.type === "path") {
      while (s > 0 && /[A-Za-z0-9._/~:@-]/.test(chars[s - 1])) s--;
      while (e < N && /[A-Za-z0-9._/~:@-]/.test(chars[e])) e++;
      while (s < e && /[:;,@)]/.test(chars[s])) s++;
      while (e > s && /[.,:;)]/.test(chars[e - 1])) e--;
      const text = chars.slice(s, e).join("");
      if (text.includes("://")) continue;
      if (!/[A-Za-z0-9]{2,}/.test(text)) continue;
      if (!text.includes("/") && !/\.[A-Za-z][A-Za-z0-9]{0,5}(?::\d+)?$/.test(text)) continue;
      candidates.push({ type: "path", start: s, end: e, text });
    } else if (sp.type === "id") {
      while (s > 0 && /[A-Za-z0-9_-]/.test(chars[s - 1])) s--;
      while (e < N && /[A-Za-z0-9_-]/.test(chars[e])) e++;
      while (s < e && /[-_]/.test(chars[s])) s++;
      while (e > s && /[-_]/.test(chars[e - 1])) e--;
      const text = chars.slice(s, e).join("");
      if (text.length < 3) continue;
      if (/^\d{1,3}$/.test(text)) continue;
      if (!/[0-9]/.test(text) && !/^[A-Z][A-Z0-9_-]{2,}$/.test(text)) continue;
      candidates.push({ type: "id", start: s, end: e, text });
    } else if (sp.type === "mention") {
      if (chars[s] !== "@") {
        while (s > 0 && /[A-Za-z0-9_-]/.test(chars[s - 1])) s--;
        if (s > 0 && chars[s - 1] === "@") s--;
      }
      if (chars[s] !== "@") continue;
      if (s > 0 && !/[\s([{"',:;]/.test(chars[s - 1])) continue;
      while (e < N && /[A-Za-z0-9_-]/.test(chars[e])) e++;
      while (e > s && /[-_]/.test(chars[e - 1])) e--;
      const text = chars.slice(s, e).join("");
      if (!/^@[A-Za-z][A-Za-z0-9_-]{1,}$/.test(text)) continue;
      candidates.push({ type: "mention", start: s, end: e, text });
    } else if (sp.type === "flag") {
      if (chars[s] !== "-") {
        while (s > 0 && /[A-Za-z0-9_-]/.test(chars[s - 1])) s--;
      }
      while (s > 0 && chars[s - 1] === "-") s--;
      if (chars[s] !== "-") continue;
      if (s > 0 && !/[\s([{"'`]/.test(chars[s - 1])) continue;
      while (e < N && /[A-Za-z0-9_=-]/.test(chars[e])) e++;
      const text = chars.slice(s, e).join("");
      if (!/^--?[A-Za-z][A-Za-z0-9_=-]*$/.test(text)) continue;
      candidates.push({ type: "flag", start: s, end: e, text });
    } else if (sp.type === "status_ok" || sp.type === "status_err") {
      while (s > 0 && /[0-9A-Za-z]/.test(chars[s - 1])) s--;
      while (e < N && /[0-9A-Za-z]/.test(chars[e])) e++;
      const text = chars.slice(s, e).join("");
      if (text.length < 2) continue;
      candidates.push({ type: sp.type, start: s, end: e, text });
    } else if (sp.type === "metric") {
      while (s > 0 && /[0-9.,]/.test(chars[s - 1])) s--;
      while (s < e && /[.,]/.test(chars[s])) s++;
      while (e < N && /[0-9.,/%]/.test(chars[e])) e++;
      if (e > s && /[A-Za-z/]/.test(chars[e - 1])) {
        while (e < N && /[A-Za-z/%]/.test(chars[e])) e++;
      } else if (e < N && /[A-Za-z%×]/.test(chars[e])) {
        const tail = chars.slice(e, Math.min(N, e + 8)).join("");
        const um = UNIT_ATTACH_RE.exec(tail);
        if (um) e += Array.from(um[0]).length;
      }
      while (e > s && /[.,/]/.test(chars[e - 1])) e--;
      const text = chars.slice(s, e).join("");
      if (!/\d/.test(text)) continue;
      candidates.push({ type: "metric", start: s, end: e, text });
    } else {
      const text = chars.slice(s, e).join("");
      if (text.trim().length <= 1 && !/^\d$/.test(text.trim())) continue;
      candidates.push({ type: sp.type, start: s, end: e, text });
    }
  }

  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const spans = [];
  let prevEnd = 0;
  for (const sp of candidates) {
    if (sp.start < prevEnd) continue;
    spans.push(sp);
    prevEnd = sp.end;
  }
  return spans;
}

function coalesceKeyForBlock(b) {
  if (!b.coalesce) return null;
  if (b.role === "http_log") {
    const m = /(GET|POST|PUT|DELETE|PATCH|HEAD)\s+(\/[^\s?]*)/.exec(b.text);
    const st = /\b([1-5]\d{2})\b/.exec(b.text);
    if (m) return `http:${m[1]} ${m[2]} ${st ? st[1] : ""}`.trim();
  }
  if (b.role === "heartbeat") {
    const norm = b.text.replace(/\d+(?:\.\d+)?/g, "#").replace(/\s+/g, " ").trim();
    return `hb:${norm.slice(0, 48)}`;
  }
  return `${b.role}:${b.text.replace(/\d+(?:\.\d+)?/g, "#").slice(0, 48)}`;
}

function extractLatencyMs(text) {
  const m = /(\d+(?:\.\d+)?)\s*ms\b/i.exec(text);
  return m ? parseFloat(m[1]) : null;
}

/**
 * Deterministically parse structured `@table` text into `{ headers, rows, alignments }`,
 * handling Unicode box-drawing (`┌─┬─┐` / `│`), ASCII pipe/markdown (`+---+` / `|`),
 * inline-pipe (`a   b │ c`), and whitespace-aligned CLI tables (`kubectl`, `docker ps`).
 * Returns `null` if rows do not form a consistent >=2-column grid (callers fall back to `<pre>`).
 */
export function parseTableMeta(text) {
  if (!text) return null;
  const rawLines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (rawLines.length < 2) return null;

  const BORDER_RE = /^[\s┌┐└┘├┤┬┴┼─═║╔╗╚╝╠╣╦╩╬┃━+|=-]{3,}$/;
  const isNumericCell = (v) =>
    /^(?:[-+]?\$?\d[\d.,]*(?:\s*(?:%|ms|us|ns|s|m|h|d|B|kB|KB|MB|GB|TB|MiB|GiB|it\/s|s\/it|x|×))?|\d+\/\d+)$/i.test(
      v.trim()
    );

  // Case 1: Box-drawing or Markdown/ASCII pipe-delimited table
  const pipeLines = rawLines.filter((l) => !BORDER_RE.test(l));
  const looksPipeBox =
    pipeLines.length >= 2 &&
    pipeLines.every((l) => /^\s*[│║|]/.test(l) || (l.match(/[│║|]/g) || []).length >= 2);

  let parsedRows = null;
  let hasHeaderRule = false;

  if (looksPipeBox) {
    const out = [];
    let seenData = 0;
    for (const l of rawLines) {
      if (BORDER_RE.test(l)) {
        if (seenData === 1) hasHeaderRule = true;
        continue;
      }
      const trimmed = l.trim().replace(/^[│║|]\s*/, "").replace(/\s*[│║|]$/, "");
      const cells = trimmed.split(/\s*[│║|]\s*/).map((c) => c.trim());
      out.push(cells);
      seenData++;
    }
    const cols = out[0] ? out[0].length : 0;
    if (cols >= 2 && out.length >= 2 && out.every((r) => r.length === cols)) {
      parsedRows = out;
    }
  }

  // Case 2: Inline-pipe + 2+ space columns (e.g. Vite bundle output `dist/foo  4.12 kB │ gzip: 1.84 kB`)
  if (!parsedRows && pipeLines.length >= 2) {
    const splitInline = pipeLines.map((l) =>
      l
        .trim()
        .replace(/([A-Za-z0-9_]+:)\s{2,}(?=\S)/g, "$1 ")
        .split(/(?:\s*[│|]\s*|\s{2,})/)
        .map((c) => c.trim())
        .filter((c) => c.length > 0)
    );
    const cols = splitInline[0] ? splitInline[0].length : 0;
    if (cols >= 2 && splitInline.every((r) => r.length === cols)) {
      parsedRows = splitInline;
    }
  }

  // Case 3: Pure whitespace-aligned CLI table (`NAME   READY   STATUS   RESTARTS   AGE`)
  if (!parsedRows && pipeLines.length >= 2) {
    const splitWs = pipeLines.map((l) =>
      l
        .trim()
        .split(/\s{2,}/)
        .map((c) => c.trim())
        .filter((c) => c.length > 0)
    );
    const cols = splitWs[0] ? splitWs[0].length : 0;
    if (cols >= 2 && splitWs.every((r) => r.length === cols)) {
      parsedRows = splitWs;
    }
  }

  if (!parsedRows || parsedRows.length < 2) return null;

  const firstRow = parsedRows[0];
  const allCapsHeader =
    firstRow.length >= 2 &&
    firstRow.every((c) => /^[A-Z][A-Z0-9 _./%-]*$/.test(c) && /[A-Z]/.test(c));
  const useHeader = hasHeaderRule || allCapsHeader;
  const headers = useHeader ? firstRow : null;
  const rows = useHeader ? parsedRows.slice(1) : parsedRows;
  if (rows.length === 0) return null;

  const numCols = firstRow.length;
  const alignments = [];
  for (let c = 0; c < numCols; c++) {
    const numCount = rows.filter((r) => isNumericCell(r[c] || "")).length;
    alignments.push(numCount >= Math.ceil(rows.length * 0.6) ? "right" : "left");
  }

  return { headers, rows, alignments };
}

function mergeAdjacentStructuredBlocks(blocks, linePreds = null) {
  const TABLE_BORDER_LINE_RE = /^[\s┌┐└┘├┤┬┴┼─═║╔╗╚╝╠╣╦╩╬┃━+|=-]{3,}$/;
  const EMPTY_OR_GUTTER_RE = /^\s*[|│]?\s*$/;

  const linePlainByIdx = new Map();
  if (Array.isArray(linePreds)) {
    for (const lp of linePreds) {
      if (lp && typeof lp.lineIdx === "number") {
        linePlainByIdx.set(lp.lineIdx, lp.plain || "");
      }
    }
  }

  function isGapOnlyEmptyOrGutter(prevEnd, nextStart) {
    if (nextStart <= prevEnd + 1) return true;
    if (!linePreds || nextStart - prevEnd > 3) return false;
    for (let ln = prevEnd + 1; ln < nextStart; ln++) {
      const txt = linePlainByIdx.get(ln);
      if (txt === undefined || !EMPTY_OR_GUTTER_RE.test(txt)) return false;
    }
    return true;
  }

  const normalized = blocks.map((b) => ({
    ...b,
    spans: [...(b.spans || [])],
    ansiStyles: [...(b.ansiStyles || [])],
    sourceLines: [...(b.sourceLines || [])],
  }));
  for (let i = 0; i < normalized.length; i++) {
    const b = normalized[i];
    if (b.role === "table") continue;
    if (!TABLE_BORDER_LINE_RE.test(b.text) || !/[┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬]/.test(b.text)) continue;
    const prev = i > 0 ? normalized[i - 1] : null;
    const next = i + 1 < normalized.length ? normalized[i + 1] : null;
    const adjPrev =
      prev &&
      prev.role === "table" &&
      prev.sourceLines.length &&
      b.sourceLines.length &&
      b.sourceLines[0] <= prev.sourceLines[prev.sourceLines.length - 1] + 1;
    const adjNext =
      next &&
      next.role === "table" &&
      next.sourceLines.length &&
      b.sourceLines.length &&
      next.sourceLines[0] <= b.sourceLines[b.sourceLines.length - 1] + 1;
    if (adjPrev || adjNext) {
      b.role = "table";
      b.collapse = false;
      b.coalesce = false;
    }
  }

  const merged = [];
  for (const b of normalized) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    const hasLines = prev && prev.sourceLines.length > 0 && b.sourceLines.length > 0;
    const prevEnd = hasLines ? prev.sourceLines[prev.sourceLines.length - 1] : -999;
    const nextStart = hasLines ? b.sourceLines[0] : 999;
    const isConsecutive = hasLines && nextStart <= prevEnd + 1;

    const canMergeTable =
      isConsecutive &&
      prev.role === "table" &&
      b.role === "table" &&
      !prev.supersededChars &&
      !b.supersededChars &&
      !b.timestamp &&
      !b.source;

    const canMergeCode =
      hasLines &&
      isGapOnlyEmptyOrGutter(prevEnd, nextStart) &&
      prev.role === "code_diff" &&
      b.role === "code_diff" &&
      prev.collapse === b.collapse &&
      !prev.supersededChars &&
      !b.supersededChars &&
      !b.timestamp &&
      !b.source;

    const canMergeError =
      isConsecutive &&
      prev.role === "error" &&
      b.role === "error" &&
      prev.collapse === b.collapse &&
      !prev.supersededChars &&
      !b.supersededChars &&
      !b.timestamp &&
      !b.source;

    if (canMergeTable || canMergeCode || canMergeError) {
      const offset = Array.from(prev.text).length + 1;
      prev.text = prev.text + "\n" + b.text;
      for (const sp of b.spans) {
        prev.spans.push({ ...sp, start: sp.start + offset, end: sp.end + offset });
      }
      for (const st of b.ansiStyles) {
        prev.ansiStyles.push({ ...st, start: st.start + offset, end: st.end + offset });
      }
      for (const ln of b.sourceLines) {
        if (!prev.sourceLines.includes(ln)) prev.sourceLines.push(ln);
      }
      prev.sourceRange = {
        startLine: prev.sourceLines[0],
        endLine: prev.sourceLines[prev.sourceLines.length - 1],
      };
      prev.coalesce = false;
    } else {
      merged.push(b);
    }
  }
  return merged;
}

export function coalesceBlocks(blocks) {
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const key = coalesceKeyForBlock(b);
    if (!key) {
      out.push(b);
      continue;
    }
    const prev = out.length > 0 ? out[out.length - 1] : null;
    if (prev && prev.coalesceKey === key) {
      prev.coalescedItems.push(b);
      prev.coalesceCount = prev.coalescedItems.length;
      const ms = extractLatencyMs(b.text);
      if (ms !== null) prev.latenciesMs.push(ms);
      if (b.timestamp) prev.lastTimestamp = b.timestamp;
      if (Array.isArray(b.sourceLines) && b.sourceLines.length) {
        prev.sourceLines = Array.from(new Set([...(prev.sourceLines || []), ...b.sourceLines])).sort(
          (a, c) => a - c
        );
      }
      if (b.sourceRange && prev.sourceRange) {
        prev.sourceRange = {
          startLine: Math.min(prev.sourceRange.startLine, b.sourceRange.startLine),
          endLine: Math.max(prev.sourceRange.endLine, b.sourceRange.endLine),
        };
      }
    } else {
      const ms = extractLatencyMs(b.text);
      out.push({
        ...b,
        sourceLines: Array.isArray(b.sourceLines) ? [...b.sourceLines] : b.sourceLines,
        coalesceKey: key,
        coalesceCount: 1,
        coalescedItems: [b],
        latenciesMs: ms !== null ? [ms] : [],
        lastTimestamp: b.timestamp,
      });
    }
  }
  return out;
}

/**
 * Decode stitched per-line 6-head predictions into structured lossless TermPrism IR v2 blocks.
 * @param {Array} linePreds
 * @param {{ spanMode?: "auto" | "deterministic" | "neural", paneWidth?: number | null }} [opts]
 */
export function decodeLinePredictionsV2(linePreds, { spanMode = "auto", paneWidth = null } = {}) {
  const numRoles = ROLES.length;

  const logicalStreams = [];
  let curStream = null;

  function flushStream() {
    if (curStream) {
      logicalStreams.push(curStream);
      curStream = null;
    }
  }

  const TABLE_BORDER_LINE_RE = /^\s*[\s┌┐└┘├┤┬┴┼─═║╔╗╚╝╠╣╦╩╬┃━+|=-]{3,}$/;
  const TABLE_BOX_ROW_RE = /^\s*[│║|].*[│║|]\s*$/;
  const MD_TABLE_SEP_RE = /^\s*\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?\s*$/;
  const TABLE_GRID_CHAR_RE = /[┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬]/;
  const BARE_UNICODE_RULE_RE = /^\s*([─━═┄┅┈┉╌╍])\1{3,}\s*$/;
  const FENCE_RE = /^\s*(`{3,}|~{3,})/;
  const DIFF_HEADER_RE = /^(?:diff --git\s|@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@|(?:---|\+\+\+)\s+(?:[ab]\/|\/dev\/null))/;
  const DIFF_META_RE = /^(?:index\s+[0-9a-f]+\.\.[0-9a-f]+|(?:old|new)\s+mode\s+\d+|similarity index\s+\d+%|rename (?:from|to)\s+|Binary files\s+|\\ No newline at end of file)/;
  const COMPOSER_PROMPT_RE = /^\s*[>❯›](?:\s|$)/;
  const LIST_ITEM_START_RE = /^\s*(?:[•●▪◦‣⁃]\s+\S|[-*]\s+\S|\d{1,3}[.)]\s+\S)/;

  const nLines = linePreds.length;
  const inFence = new Uint8Array(nLines);
  let openFenceChar = null;
  let openFenceLen = 0;
  for (let i = 0; i < nLines; i++) {
    const fm = FENCE_RE.exec(linePreds[i].plain);
    if (fm) {
      const tok = fm[1];
      if (!openFenceChar) {
        openFenceChar = tok[0];
        openFenceLen = tok.length;
        inFence[i] = 1;
      } else if (tok[0] === openFenceChar && tok.length >= openFenceLen && linePreds[i].plain.trim() === tok) {
        inFence[i] = 1;
        openFenceChar = null;
        openFenceLen = 0;
      } else {
        inFence[i] = 1;
      }
    } else if (openFenceChar) {
      inFence[i] = 1;
    }
  }

  // Track unified diff headers & hunk bodies so diffs are never altered by composer/divider guards.
  const inDiff = new Uint8Array(nLines);
  let activeDiffHunk = false;
  for (let i = 0; i < nLines; i++) {
    const p = linePreds[i].plain;
    if (DIFF_HEADER_RE.test(p)) {
      inDiff[i] = 1;
      activeDiffHunk = true;
      continue;
    }
    if (activeDiffHunk) {
      if (DIFF_META_RE.test(p) || /^[+-]/.test(p) || (p.length > 0 && p[0] === " ")) {
        inDiff[i] = 1;
        continue;
      }
      activeDiffHunk = false;
    }
  }

  const getRuleInfo = (plain) => {
    if (!BARE_UNICODE_RULE_RE.test(plain)) return null;
    const t = plain.trim();
    const cps = Array.from(t);
    return { ch: cps[0], len: cps.length };
  };

  const isTableLine = (idx) => {
    const s = linePreds[idx].plain;
    return (
      TABLE_BOX_ROW_RE.test(s) ||
      MD_TABLE_SEP_RE.test(s) ||
      (TABLE_GRID_CHAR_RE.test(s) && !BARE_UNICODE_RULE_RE.test(s))
    );
  };

  const isTableNeighbor = (idx) => {
    for (let d of [-1, 1]) {
      let k = idx + d;
      while (k >= 0 && k < nLines && linePreds[k].plain.trim().length === 0) k += d;
      if (k >= 0 && k < nLines && isTableLine(k)) return true;
    }
    return false;
  };

  const isNearPaneWidthRule = (info) => {
    if (!info) return false;
    if (paneWidth && paneWidth >= 24) {
      return info.len >= Math.max(16, Math.floor(paneWidth * 0.55));
    }
    return info.len >= 24;
  };

  // Precompute trailing non-blank counts so paired composer-frame forcing stays
  // strictly scoped to the bottom composer zone (0-6 footer/status lines below bottom rail).
  const trailingNonBlankAfter = new Int32Array(nLines);
  let nbAfter = 0;
  for (let i = nLines - 1; i >= 0; i--) {
    trailingNonBlankAfter[i] = nbAfter;
    if (linePreds[i].plain.trim().length > 0) nbAfter++;
  }
  const isInComposerZone = (bottomIdx) => trailingNonBlankAfter[bottomIdx] <= 6;

  // Pre-join structural guard: detect paired near-pane-width TUI composer rails in the composer
  // zone (e.g. agy / Claude Code / Codex `───...` bracketing `>`/`❯`) and standalone wide Unicode
  // dividers outside fenced code, tables, and diffs.
  const forcedRole = new Array(nLines).fill(null);
  const forceBreakBefore = new Uint8Array(nLines);
  const forceBreakAfter = new Uint8Array(nLines);

  for (let i = 0; i < nLines; i++) {
    if (inFence[i] || inDiff[i] || isTableNeighbor(i)) continue;
    const rTop = getRuleInfo(linePreds[i].plain);
    if (!rTop || !isNearPaneWidthRule(rTop)) continue;

    let matchedBottom = -1;
    const maxScan = Math.min(nLines - 1, i + 9);
    for (let j = i + 1; j <= maxScan; j++) {
      if (inFence[j] || inDiff[j]) break;
      const rBot = getRuleInfo(linePreds[j].plain);
      if (
        rBot &&
        rBot.ch === rTop.ch &&
        isNearPaneWidthRule(rBot) &&
        Math.abs(rBot.len - rTop.len) <= Math.max(4, Math.floor(rTop.len * 0.25)) &&
        !isTableNeighbor(j) &&
        isInComposerZone(j)
      ) {
        const innerNonBlank = [];
        let hasExcludedInner = false;
        for (let k = i + 1; k < j; k++) {
          const p = linePreds[k].plain;
          if (p.trim().length === 0) continue;
          if (inFence[k] || inDiff[k] || isTableLine(k)) {
            hasExcludedInner = true;
            break;
          }
          innerNonBlank.push(k);
        }
        if (
          !hasExcludedInner &&
          innerNonBlank.length >= 1 &&
          innerNonBlank.length <= 6 &&
          COMPOSER_PROMPT_RE.test(linePreds[innerNonBlank[0]].plain)
        ) {
          forcedRole[i] = "chrome";
          forcedRole[j] = "chrome";
          forceBreakBefore[i] = 1;
          forceBreakAfter[i] = 1;
          forceBreakBefore[j] = 1;
          forceBreakAfter[j] = 1;
          for (let idx = 0; idx < innerNonBlank.length; idx++) {
            const k = innerNonBlank[idx];
            forcedRole[k] = "prompt";
            if (idx === 0 || COMPOSER_PROMPT_RE.test(linePreds[k].plain)) {
              forceBreakBefore[k] = 1;
            }
          }
          forceBreakAfter[innerNonBlank[innerNonBlank.length - 1]] = 1;
          matchedBottom = j;
          break;
        }
      }
    }
    if (matchedBottom !== -1) {
      i = matchedBottom;
    }
  }

  // Standalone wide Unicode horizontal dividers (outside fenced code, tables & diffs)
  for (let i = 0; i < nLines; i++) {
    if (forcedRole[i] || inFence[i] || inDiff[i] || isTableNeighbor(i)) continue;
    const r = getRuleInfo(linePreds[i].plain);
    if (r && isNearPaneWidthRule(r)) {
      forcedRole[i] = "chrome";
      forceBreakBefore[i] = 1;
      forceBreakAfter[i] = 1;
    }
  }

  // Fenced-code & unified-diff preservation invariant: never allow chrome/STRIP_CHROME inside a code fence or diff hunk.
  for (let i = 0; i < nLines; i++) {
    if ((inFence[i] || inDiff[i]) && !forcedRole[i]) {
      const lp = linePreds[i];
      if (lp.role === "chrome" || lp.charAct.some((a) => a === ACT_STRIP_CHROME)) {
        forcedRole[i] = "code_diff";
      }
    }
  }

  for (let i = 0; i < nLines; i++) {
    const lp = linePreds[i];
    const prevLp = i > 0 ? linePreds[i - 1] : null;
    let prevJoin = prevLp ? prevLp.nlOp : "KEEP_NL";
    // Never unwrap/join across table border lines, closed box-drawing table rows,
    // forced composer/divider boundaries, forced role transitions, or sibling list starts.
    if (prevLp && (prevJoin === "JOIN_SPACE" || prevJoin === "JOIN_EMPTY")) {
      const hitTable =
        TABLE_BORDER_LINE_RE.test(lp.plain) ||
        TABLE_BORDER_LINE_RE.test(prevLp.plain) ||
        TABLE_BOX_ROW_RE.test(prevLp.plain) ||
        (prevLp.role === "table" && lp.role === "table" && TABLE_BOX_ROW_RE.test(lp.plain));
      const hitForcedBoundary =
        forceBreakBefore[i] === 1 ||
        forceBreakAfter[i - 1] === 1 ||
        forcedRole[i] !== forcedRole[i - 1];
      const hitSiblingListStart =
        !inFence[i] &&
        !inFence[i - 1] &&
        !inDiff[i] &&
        !inDiff[i - 1] &&
        prevLp.role !== "code_diff" &&
        lp.role !== "code_diff" &&
        prevLp.role !== "table" &&
        lp.role !== "table" &&
        LIST_ITEM_START_RE.test(lp.plain) &&
        !/^(?:---|\+\+\+|@@)/.test(lp.plain.trim());
      if (hitTable || hitForcedBoundary || hitSiblingListStart) {
        prevJoin = "KEEP_NL";
      }
    }
    const isCont = prevJoin === "JOIN_SPACE" || prevJoin === "JOIN_EMPTY";

    if (lp.role === "blank" && lp.plainChars.length === 0) {
      flushStream();
      continue;
    }

    if (!isCont || !curStream) {
      flushStream();
      curStream = {
        chars: [],
        acts: [],
        bios: [],
        styleCodes: [],
        roleVecs: [],
        cols: [],
        coals: [],
        charLineIdx: [],
        sourceLines: [],
        rawLines: [],
        ptyOverwrites: 0,
        forcedRole: forcedRole[i],
      };
    } else if (prevJoin === "JOIN_SPACE") {
      const lastCh = curStream.chars.length > 0 ? curStream.chars[curStream.chars.length - 1] : " ";
      if (lastCh !== " ") {
        const prevSc = curStream.styleCodes.length > 0 ? curStream.styleCodes[curStream.styleCodes.length - 1] : 0;
        let nextFirstIdx = 0;
        while (nextFirstIdx < lp.plainChars.length && lp.plainChars[nextFirstIdx] === " ") nextFirstIdx++;
        const nextSc =
          lp.charStyleCodes && nextFirstIdx < lp.charStyleCodes.length ? lp.charStyleCodes[nextFirstIdx] || 0 : 0;
        curStream.chars.push(" ");
        curStream.acts.push(ACT_KEEP);
        curStream.bios.push(0);
        curStream.styleCodes.push(prevSc === nextSc ? prevSc : 0);
        curStream.roleVecs.push(null);
        curStream.cols.push(lp.collapseScore);
        curStream.coals.push(lp.coalesceScore);
        curStream.charLineIdx.push(lp.lineIdx);
      }
    }

    const startTrim =
      isCont && prevJoin === "JOIN_SPACE"
        ? (() => {
            let k = 0;
            while (k < lp.plainChars.length && lp.plainChars[k] === " ") k++;
            return k;
          })()
        : 0;

    const lineForced = forcedRole[i];
    for (let c = startTrim; c < lp.plainChars.length; c++) {
      curStream.chars.push(lp.plainChars[c]);
      const act =
        lineForced === "chrome"
          ? ACT_STRIP_CHROME
          : lineForced === "prompt" || lineForced === "code_diff"
          ? ACT_KEEP
          : lp.charAct[c];
      curStream.acts.push(act);
      curStream.bios.push(lp.charBio[c]);
      curStream.styleCodes.push(lp.charStyleCodes && c < lp.charStyleCodes.length ? lp.charStyleCodes[c] || 0 : 0);
      curStream.roleVecs.push(lp.charRoleVecs[c]);
      curStream.cols.push(lp.charCol[c]);
      curStream.coals.push(lp.charCoal[c]);
      curStream.charLineIdx.push(lp.lineIdx);
    }
    curStream.sourceLines.push(lp.lineIdx);
    curStream.rawLines.push(lp.plain);
    curStream.ptyOverwrites += lp.crOverwrites || 0;
  }
  flushStream();

  // Detect whether the model emitted ANY non-O BIO predictions across this stream (handles zero-BIO v3 models!)
  let hasAnyNeuralBio = false;
  if (spanMode === "auto") {
    outer: for (const st of logicalStreams) {
      for (let c = 0; c < st.bios.length; c++) {
        if (st.bios[c] !== 0) {
          hasAnyNeuralBio = true;
          break outer;
        }
      }
    }
  }
  const useDeterministicSpans = spanMode === "deterministic" || (spanMode === "auto" && !hasAnyNeuralBio);

  const rawBlocks = [];
  for (const st of logicalStreams) {
    const segments = [];
    let segStart = 0;
    let hasKeptInSeg = false;

    for (let c = 0; c < st.chars.length; c++) {
      const a = st.acts[c];
      if (a === ACT_SPLIT_BEFORE && hasKeptInSeg) {
        segments.push([segStart, c]);
        segStart = c;
        hasKeptInSeg = false;
      }
      if (a !== ACT_SUPERSEDED && a !== ACT_STRIP_CHROME && st.chars[c].trim().length > 0) {
        hasKeptInSeg = true;
      }
    }
    segments.push([segStart, st.chars.length]);

    for (const [s0, s1] of segments) {
      let supText = "";
      let supChars = 0;
      let keptIdx = [];
      let firstSupPos = -1;
      let nonSupBeforeFirstSup = false;

      for (let c = s0; c < s1; c++) {
        if (st.acts[c] === ACT_SUPERSEDED) {
          if (firstSupPos === -1) firstSupPos = c;
          supChars++;
          supText += st.chars[c];
        } else {
          keptIdx.push(c);
          if (firstSupPos === -1 && st.chars[c].trim().length > 0) {
            nonSupBeforeFirstSup = true;
          }
        }
      }

      if (supChars > 0) {
        const keptPreview = keptIdx.map((c) => st.chars[c]).join("").trim();
        const PROG_MARKER_RE = /%\||it\/s\]|s\/it\]|Downloading\s*\[|Building\s*\[|Compiling\s*\[|\[[=>#-]{2,}/;
        const hasProgSignal =
          PROG_MARKER_RE.test(supText) || (keptPreview.length > 0 && parseProgressMeta(keptPreview) !== null);
        const isContiguousOrProg = !nonSupBeforeFirstSup || keptIdx.length === 0 || PROG_MARKER_RE.test(supText);
        if (!hasProgSignal || !isContiguousOrProg) {
          supChars = 0;
          supText = "";
          keptIdx = [];
          for (let c = s0; c < s1; c++) keptIdx.push(c);
        }
      }
      if (keptIdx.length === 0) continue;

      const roleSum = new Float64Array(numRoles);
      let colSum = 0;
      let coalSum = 0;
      let cnt = 0;
      const segLineSet = new Set();
      for (const c of keptIdx) {
        const rv = st.roleVecs[c];
        if (rv) {
          for (let r = 0; r < numRoles; r++) roleSum[r] += rv[r];
        }
        colSum += st.cols[c];
        coalSum += st.coals[c];
        cnt++;
        if (st.charLineIdx[c] !== undefined) segLineSet.add(st.charLineIdx[c]);
      }
      if (supChars > 0) {
        for (let c = s0; c < s1; c++) {
          if (st.acts[c] === ACT_SUPERSEDED && st.charLineIdx[c] !== undefined) {
            segLineSet.add(st.charLineIdx[c]);
          }
        }
      }
      const roleId = argmaxSlice(roleSum, 0, numRoles);
      let role = st.forcedRole || ROLES[roleId];
      const collapse = colSum / Math.max(1, cnt) > 0.0;
      const coalesce = coalSum / Math.max(1, cnt) > 0.0;

      const segChars = keptIdx.map((c) => st.chars[c]);
      const segActs = keptIdx.map((c) => st.acts[c]);
      const segBios = keptIdx.map((c) => st.bios[c]);
      const segStyleCodes = keptIdx.map((c) => st.styleCodes[c] || 0);
      const segRaw = segChars.join("");

      let tsBuf = null;
      let srcBuf = null;
      let bodyStart = 0;
      const prefixRe =
        /^(\^C\s*)?(\[\s*(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?|[\d:.]+s?)\s*\])?\s*(\[[A-Za-z0-9_.:-]+\]|@[a-z][a-z0-9_-]*:)?\s*/;
      const hasLift = segActs.some((a) => a === ACT_LIFT_TS || a === ACT_LIFT_SRC);
      const hasIsoTs = /^\[\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(segRaw);
      if ((hasLift || hasIsoTs) && role !== "chrome" && role !== "blank") {
        const pm = prefixRe.exec(segRaw);
        if (pm && (pm[2] || pm[3])) {
          if (pm[2]) tsBuf = pm[2].trim();
          if (pm[3]) srcBuf = pm[3].trim().replace(/^\[|\]$|:$/g, "");
          bodyStart = Array.from(segRaw.slice(0, pm[0].length)).length;
        }
      }

      const BOX_GLYPH_RE = /[╭╮╰╯│─┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬┃━]/;
      const TABLE_GRID_RE = /[┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬]/;
      const preserveTableGrid = st.forcedRole !== "chrome" && (role === "table" || TABLE_GRID_RE.test(segRaw));
      const hasAlnum = /[A-Za-z0-9]/.test(segRaw);

      const bodyChars = [];
      const bodyBios = [];
      const bodyStyleCodes = [];
      for (let k = bodyStart; k < segChars.length; k++) {
        if (segActs[k] === ACT_STRIP_CHROME && !preserveTableGrid) {
          if (BOX_GLYPH_RE.test(segChars[k]) || !hasAlnum) {
            continue;
          }
        }
        bodyChars.push(segChars[k]);
        bodyBios.push(segBios[k]);
        bodyStyleCodes.push(segStyleCodes[k]);
      }

      let cleanText = bodyChars.join("");
      let cleanBios = bodyBios;
      let cleanStyleCodes = bodyStyleCodes;
      if (role !== "chrome" && role !== "blank" && cleanText.trim().length === 0 && segRaw.trim().length > 0) {
        cleanText = segRaw;
        cleanBios = segBios;
        cleanStyleCodes = segStyleCodes;
      }

      // Keep compiler diagnostic gutter caret/pointer lines (e.g. rustc `   |   ^^^^^ ...`)
      // as aligned code_diff so leading indentation is preserved and they stay attached to the snippet.
      const COMPILER_GUTTER_CARET_RE = /^\s*(?:\d+\s*)?[|│]\s+.*(?:\^{2,}|~{2,}|-{3,})/;
      if (role === "error" && COMPILER_GUTTER_CARET_RE.test(cleanText)) {
        role = "code_diff";
      }

      const trimmed = role === "code_diff" ? cleanText.trimEnd() : cleanText.trim();
      if (role === "chrome" && !hasAlnum && !preserveTableGrid) continue;
      if (!trimmed.trim() && (role === "chrome" || role === "blank")) continue;

      const leadTrim =
        role === "code_diff"
          ? 0
          : Array.from(cleanText.slice(0, cleanText.length - cleanText.trimStart().length)).length;
      const trimmedChars = Array.from(trimmed);
      const trimmedBios = cleanBios.slice(leadTrim, leadTrim + trimmedChars.length);
      const trimmedStyleCodes = cleanStyleCodes.slice(leadTrim, leadTrim + trimmedChars.length);
      const ansiStyles = encodeAnsiStyleRuns(trimmedStyleCodes);
      const spans = useDeterministicSpans
        ? extractSpansDeterministic(trimmed)
        : extractSpans(trimmedChars, trimmedBios);

      const supFrameCount =
        supChars > 0
          ? Math.max(1, (supText.match(/%\||Downloading \[|Building \[|Compiling \[/g) || []).length)
          : st.ptyOverwrites > 0 && role === "progress"
            ? st.ptyOverwrites
            : 0;
      const progressMeta = role === "progress" ? parseProgressMeta(trimmed) : null;
      if (role === "progress" && !progressMeta && supChars === 0 && (tsBuf || srcBuf)) {
        role = "log_entry";
      }

      const segLines = segLineSet.size > 0 ? Array.from(segLineSet).sort((a, b) => a - b) : [...st.sourceLines];
      let blockIndent = leadTrim;
      if (role !== "code_diff" && blockIndent === 0 && bodyStart === 0 && segLines.length > 0) {
        const firstRaw = linePreds[segLines[0]]?.plain;
        if (typeof firstRaw === "string") {
          const rawTrimmed = firstRaw.trimStart();
          const rawLead = Array.from(firstRaw.slice(0, firstRaw.length - rawTrimmed.length)).length;
          if (
            rawLead > 0 &&
            rawTrimmed.length > 0 &&
            trimmed.startsWith(rawTrimmed.slice(0, Math.min(12, rawTrimmed.length)))
          ) {
            blockIndent = rawLead;
          }
        }
      }
      rawBlocks.push({
        role,
        indent: blockIndent,
        collapse,
        coalesce,
        timestamp: tsBuf,
        source: srcBuf,
        text: trimmed,
        spans,
        ansiStyles,
        progress: progressMeta,
        supersededChars: supChars,
        supersededFrames: supFrameCount,
        rawBeforePrune: supChars > 0 ? st.rawLines.join("\n") : null,
        sourceLines: segLines,
        sourceRange: {
          startLine: segLines[0],
          endLine: segLines[segLines.length - 1],
        },
      });
    }
  }

  const structuredBlocks = mergeAdjacentStructuredBlocks(rawBlocks, linePreds);
  for (const b of structuredBlocks) {
    if (b.role === "table") {
      b.table = parseTableMeta(b.text);
    }
  }
  const displayBlocks = coalesceBlocks(structuredBlocks);
  return { linePreds, rawBlocks: structuredBlocks, blocks: displayBlocks };
}

export function formatIRLanguage(blocks) {
  const lines = [];
  for (const b of blocks) {
    const attrs = [];
    if (b.timestamp) attrs.push(`ts="${b.timestamp}"`);
    if (b.source) attrs.push(`src="${b.source}"`);
    if (b.collapse) attrs.push("fold=true");
    if (b.coalesceCount && b.coalesceCount > 1) attrs.push(`coalesced=x${b.coalesceCount}`);
    if (b.supersededFrames > 0) attrs.push(`pruned_cr=${b.supersededFrames}`);
    if (b.progress) attrs.push(`pct=${b.progress.pct}%`);
    if (b.table) attrs.push(`grid=${b.table.rows.length}x${(b.table.headers || b.table.rows[0]).length}`);
    const attrStr = attrs.length ? ` (${attrs.join(" ")})` : "";
    const spanStr =
      b.spans && b.spans.length
        ? "  // " + b.spans.map((s) => `${s.type}:${s.text}`).slice(0, 4).join(", ")
        : "";
    lines.push(`@${b.role}${attrStr}`);
    lines.push(`  ${b.text}${spanStr}`);
  }
  return lines.join("\n");
}

function buildPacketWindows(packets, { windowTokens = 512, strideTokens = 384, singlePassLimit = 512 } = {}) {
  const totalTokens = packets.reduce((acc, p) => acc + p.tokenIds.length, 0);
  if (totalTokens === 0) return { windows: [], totalTokens: 0 };

  const windows = [];
  if (totalTokens <= singlePassLimit) {
    windows.push([0, packets.length]);
  } else {
    let start = 0;
    while (start < packets.length) {
      let end = start;
      let tokSum = 0;
      while (end < packets.length && (tokSum + packets[end].tokenIds.length <= windowTokens || end === start)) {
        tokSum += packets[end].tokenIds.length;
        end++;
      }
      windows.push([start, end]);
      if (end >= packets.length) break;

      let advSum = 0;
      let nextStart = start;
      while (nextStart < end - 1 && advSum < strideTokens) {
        advSum += packets[nextStart].tokenIds.length;
        nextStart++;
      }
      start = Math.max(start + 1, nextStart);
    }
  }
  return { windows, totalTokens };
}

function extractWindowPacketSlices(packets, wStart, wEnd, inferRes) {
  const { outputs, tokenIds, tokLocalPkt, tokCharSpan, T } = inferRes;
  const numNl = NL_OPS.length;
  const numRoles = ROLES.length;
  const numActs = ACTIONS.length;
  const numBio = BIO_TAGS.length;

  const nlData = outputs.nl_logits.data;
  const roleData = outputs.role_logits.data;
  const actData = outputs.act_logits.data;
  const bioData = outputs.bio_logits ? outputs.bio_logits.data : null;
  const colData = outputs.col_logit.data;
  const coalData = outputs.coal_logit.data;

  const pktBounds = new Map();
  for (let ti = 0; ti < T; ti++) {
    const pi = tokLocalPkt[ti];
    if (!pktBounds.has(pi)) pktBounds.set(pi, [ti, ti + 1]);
    else pktBounds.get(pi)[1] = ti + 1;
  }

  const slices = new Map();
  for (let pi = wStart; pi < wEnd; pi++) {
    const bounds = pktBounds.get(pi);
    if (!bounds) continue;
    const [tStart, tEnd] = bounds;
    const pkt = packets[pi];

    const tokRecords = [];
    const roleSum = new Float64Array(numRoles);
    let colSum = 0;
    let coalSum = 0;
    let tokCnt = 0;
    let nlOpId = null;

    for (let ti = tStart; ti < tEnd; ti++) {
      const isNl = tokenIds[ti] === NL_ID;
      const rOff = ti * numRoles;
      const actId = argmaxSlice(actData, ti * numActs, numActs);
      const bioId = bioData ? argmaxSlice(bioData, ti * numBio, numBio) : 0;

      if (isNl) {
        nlOpId = argmaxSlice(nlData, ti * numNl, numNl);
      }
      if (actId !== ACT_SUPERSEDED || isNl) {
        for (let r = 0; r < numRoles; r++) roleSum[r] += roleData[rOff + r];
      }
      colSum += colData[ti];
      coalSum += coalData[ti];
      tokCnt++;

      const [c0, c1] = tokCharSpan[ti];
      if (!isNl && c1 > c0) {
        const rVec = new Float32Array(roleData.subarray(rOff, rOff + numRoles));
        tokRecords.push({ c0, c1, actId, bioId, rVec, col: colData[ti], coal: coalData[ti] });
      }
    }

    slices.set(pi, {
      pktIdx: pi,
      lineIdx: pkt.lineIdx,
      isFinalChunk: pkt.isFinalChunk,
      tStart,
      tEnd,
      T,
      nlOpId,
      roleSum,
      colSum,
      coalSum,
      tokCnt,
      tokRecords,
    });
  }
  return slices;
}

function stitchPacketSlicesToLinePreds(packets, windows, windowSlicesList) {
  const numRoles = ROLES.length;
  const bestPktSlice = new Array(packets.length).fill(null);
  const bestPktMargin = new Array(packets.length).fill(-1);

  for (let wi = 0; wi < windows.length; wi++) {
    const [wStart, wEnd] = windows[wi];
    const slices = windowSlicesList[wi];
    for (let pi = wStart; pi < wEnd; pi++) {
      const sl = slices.get(pi);
      if (!sl) continue;
      const leftDist = wi === 0 ? 1e6 : sl.tStart;
      const rightDist = wi === windows.length - 1 ? 1e6 : sl.T - sl.tEnd;
      const margin = Math.min(leftDist, rightDist);
      if (margin > bestPktMargin[pi]) {
        bestPktMargin[pi] = margin;
        bestPktSlice[pi] = sl;
      }
    }
  }

  // Group stitched packet predictions by physical lineIdx (reassembling >479-token split lines!)
  const lineMap = new Map();
  for (let pi = 0; pi < packets.length; pi++) {
    const pkt = packets[pi];
    const sl = bestPktSlice[pi];
    if (!sl) continue;

    let acc = lineMap.get(pkt.lineIdx);
    if (!acc) {
      const nChars = pkt.plainChars.length;
      acc = {
        lineIdx: pkt.lineIdx,
        plain: pkt.plain,
        plainChars: pkt.plainChars,
        charStyleCodes: pkt.charStyleCodes || null,
        crOverwrites: pkt.crOverwrites || 0,
        nlOpId: 0,
        lineRoleSum: new Float64Array(numRoles),
        colSum: 0,
        coalSum: 0,
        tokCnt: 0,
        charAct: new Uint8Array(nChars),
        charBio: new Uint8Array(nChars),
        charRoleVecs: new Array(nChars).fill(null),
        charCol: new Float32Array(nChars),
        charCoal: new Float32Array(nChars),
      };
      lineMap.set(pkt.lineIdx, acc);
    }

    if (sl.nlOpId !== null) acc.nlOpId = sl.nlOpId;
    for (let r = 0; r < numRoles; r++) acc.lineRoleSum[r] += sl.roleSum[r];
    acc.colSum += sl.colSum;
    acc.coalSum += sl.coalSum;
    acc.tokCnt += sl.tokCnt;

    const nChars = acc.plainChars.length;
    for (const tr of sl.tokRecords) {
      const contBioId = tr.bioId > 0 && tr.bioId % 2 === 1 ? tr.bioId + 1 : tr.bioId;
      for (let c = tr.c0; c < tr.c1 && c < nChars; c++) {
        acc.charAct[c] = tr.actId === ACT_SPLIT_BEFORE && c > tr.c0 ? ACT_KEEP : tr.actId;
        acc.charBio[c] = c === tr.c0 ? tr.bioId : contBioId;
        acc.charRoleVecs[c] = tr.rVec;
        acc.charCol[c] = tr.col;
        acc.charCoal[c] = tr.coal;
      }
    }
  }

  const sortedLineIds = Array.from(lineMap.keys()).sort((a, b) => a - b);
  return sortedLineIds.map((li) => {
    const acc = lineMap.get(li);
    const roleId = argmaxSlice(acc.lineRoleSum, 0, numRoles);
    return {
      lineIdx: acc.lineIdx,
      plain: acc.plain,
      plainChars: acc.plainChars,
      charStyleCodes: acc.charStyleCodes,
      crOverwrites: acc.crOverwrites,
      nlOpId: acc.nlOpId,
      nlOp: NL_OPS[acc.nlOpId],
      roleId,
      role: ROLES[roleId],
      collapseScore: acc.colSum / Math.max(1, acc.tokCnt),
      collapse: acc.colSum / Math.max(1, acc.tokCnt) > 0.0,
      coalesceScore: acc.coalSum / Math.max(1, acc.tokCnt),
      coalesce: acc.coalSum / Math.max(1, acc.tokCnt) > 0.0,
      charAct: acc.charAct,
      charBio: acc.charBio,
      charRoleVecs: acc.charRoleVecs,
      charCol: acc.charCol,
      charCoal: acc.charCoal,
    };
  });
}

/**
 * High-level runner for `onnxruntime-web` (Browser & Node) supporting unlimited-length
 * terminal streams via overlapping line-aligned sliding windows (window=512, stride=384).
 */
export class TermPrismEngineV2 {
  constructor(ort, session, tokenizerJson) {
    this.ort = ort;
    this.session = session;
    this.tokenizer = new ByteBPE(tokenizerJson);
  }

  async _inferWindow(packets, startPkt, endPkt) {
    const tokenIds = [];
    const auxFeats = [];
    const tokLocalPkt = [];
    const tokCharSpan = [];

    for (let pi = startPkt; pi < endPkt; pi++) {
      const p = packets[pi];
      for (let k = 0; k < p.tokenIds.length; k++) {
        tokenIds.push(p.tokenIds[k]);
        auxFeats.push(p.auxFeats[k]);
        tokLocalPkt.push(pi);
        tokCharSpan.push(p.charSpans[k]);
      }
    }

    const T = tokenIds.length;
    const tokenIdsBig = new BigInt64Array(T);
    const auxFlat = new Float32Array(T * 12);
    const attnMask = new Float32Array(T);
    for (let i = 0; i < T; i++) {
      tokenIdsBig[i] = BigInt(tokenIds[i]);
      const f = auxFeats[i];
      const off = i * 12;
      for (let j = 0; j < 12; j++) auxFlat[off + j] = f[j];
      attnMask[i] = 1.0;
    }

    const feeds = {
      token_ids: new this.ort.Tensor("int64", tokenIdsBig, [1, T]),
      aux_feats: new this.ort.Tensor("float32", auxFlat, [1, T, 12]),
      attn_mask: new this.ort.Tensor("float32", attnMask, [1, T]),
    };

    const t0 = performance.now();
    const outputs = await this.session.run(feeds);
    const inferMs = performance.now() - t0;

    return { outputs, tokenIds, tokLocalPkt, tokCharSpan, T, inferMs };
  }

  async run(
    rawText,
    {
      paneWidth = null,
      dropAnsi = false,
      dropWidth = false,
      windowTokens = 512,
      strideTokens = 384,
      singlePassLimit = 512,
      inputMode = "transcript",
      spanMode = "auto",
      carryAnsi = false,
    } = {}
  ) {
    const t0 = performance.now();
    let packets;
    if (inputMode === "pty") {
      const pty = new TerminalPtyBuffer();
      pty.push(rawText);
      pty.flushPendingCr();
      const parsedLines = pty.getParsedLines();
      packets = [];
      for (let li = 0; li < parsedLines.length; li++) {
        const lp = encodeParsedLineToPackets(this.tokenizer, parsedLines[li], li, {
          paneWidth,
          dropAnsi,
          dropWidth,
          maxLineTokens: Math.min(windowTokens - 4, 480),
        });
        for (const p of lp) packets.push(p);
      }
    } else {
      const allLines = rawText.replace(/\r\n/g, "\n").split("\n");
      packets = encodeAllLines(this.tokenizer, allLines, {
        paneWidth,
        dropAnsi,
        dropWidth,
        maxLineTokens: Math.min(windowTokens - 4, 480),
        carryAnsi,
      });
    }

    const { windows, totalTokens } = buildPacketWindows(packets, {
      windowTokens,
      strideTokens,
      singlePassLimit,
    });
    if (totalTokens === 0) {
      return {
        rawSource: rawText,
        linePreds: [],
        rawBlocks: [],
        blocks: [],
        irText: "",
        timingMs: 0,
        inferMs: 0,
        tokenCount: 0,
        windowCount: 0,
      };
    }

    let totalInferMs = 0;
    const windowSlicesList = [];
    for (let wi = 0; wi < windows.length; wi++) {
      const [wStart, wEnd] = windows[wi];
      const inferRes = await this._inferWindow(packets, wStart, wEnd);
      totalInferMs += inferRes.inferMs;
      windowSlicesList.push(extractWindowPacketSlices(packets, wStart, wEnd, inferRes));
    }

    const linePreds = stitchPacketSlicesToLinePreds(packets, windows, windowSlicesList);
    const decoded = decodeLinePredictionsV2(linePreds, { spanMode, paneWidth });
    const totalMs = performance.now() - t0;

    return {
      rawSource: rawText,
      ...decoded,
      irText: formatIRLanguage(decoded.blocks),
      timingMs: totalMs,
      inferMs: totalInferMs,
      tokenCount: totalTokens,
      windowCount: windows.length,
    };
  }
}

export const TermPrismEngine = TermPrismEngineV2;

function hashPacket(p) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < p.tokenIds.length; i++) {
    h ^= p.tokenIds[i];
    h = Math.imul(h, 16777619) >>> 0;
    const f = p.auxFeats[i];
    if (f) {
      const styleBits =
        (Math.round(f[3]) & 1) |
        ((Math.round(f[4]) & 1) << 1) |
        ((Math.round(f[5]) & 1) << 2) |
        (((Math.round(f[6]) + 1) & 3) << 3) |
        ((Math.round(f[7]) & 1) << 5);
      h ^= (Math.round(f[0] * 100) << 16) ^ (Math.round(f[2] * 1000) << 6) ^ styleBits;
      h = Math.imul(h, 16777619) >>> 0;
    }
  }
  return h >>> 0;
}

/**
 * Constant-time incremental streaming wrapper around `TermPrismEngineV2`.
 * - Caches per-line encoded packets and settled per-window ONNX predictions.
 * - Re-infers ONLY windows touching appended or mutated lines (~1–2 windows = 50–80 ms),
 *   while guaranteeing bit-exact equivalence with batch `engine.run()` under identical window policy.
 * - Guards async UI publication via a monotonic `revision` counter.
 */
export class TermPrismStream {
  constructor(engine, options = {}) {
    this.engine = engine;
    this.options = {
      paneWidth: null,
      dropAnsi: false,
      dropWidth: false,
      windowTokens: 512,
      strideTokens: 384,
      singlePassLimit: 512,
      inputMode: "transcript",
      spanMode: "auto",
      carryAnsi: false,
      maxCachedWindows: 96,
      ...options,
    };
    this.revision = 0;
    this._pty = new TerminalPtyBuffer();
    this._transcriptText = "";
    this._linePackets = []; // Array<Array<packet>> indexed by physical line
    this._windowCache = new Map(); // key -> { slices, hash }
    this.lastResult = null;
  }

  reset() {
    this.revision++;
    this._pty.reset();
    this._transcriptText = "";
    this._linePackets = [];
    this._windowCache.clear();
    this.lastResult = null;
  }

  setOptions(nextOpts) {
    const prev = this.options;
    this.options = { ...prev, ...nextOpts };
    if (
      prev.paneWidth !== this.options.paneWidth ||
      prev.dropAnsi !== this.options.dropAnsi ||
      prev.dropWidth !== this.options.dropWidth ||
      prev.windowTokens !== this.options.windowTokens ||
      prev.strideTokens !== this.options.strideTokens ||
      prev.singlePassLimit !== this.options.singlePassLimit ||
      prev.inputMode !== this.options.inputMode ||
      prev.carryAnsi !== this.options.carryAnsi
    ) {
      this._linePackets = [];
      this._windowCache.clear();
    }
  }

  /**
   * Append a raw chunk (works for both `"pty"` live byte streams and `"transcript"` incremental text)
   * and return the updated IR result (or `null` if superseded by a newer concurrent update).
   */
  async pushChunk(chunk) {
    if (this.options.inputMode === "pty") {
      this._pty.push(chunk);
      const dirtyFrom = this._pty.consumeDirtyFrom();
      return this._syncParsedLines(this._pty.getParsedLines(), dirtyFrom, null);
    }
    this._transcriptText += chunk;
    return this.setText(this._transcriptText);
  }

  /**
   * Replace the full transcript text, diffing against previously cached lines so only
   * changed/appended tail lines and their touching windows are re-encoded and re-inferred.
   */
  async setText(rawText) {
    this._transcriptText = rawText;
    if (this.options.inputMode === "pty") {
      this._pty.reset();
      this._pty.push(rawText);
      this._pty.flushPendingCr();
      return this._syncParsedLines(this._pty.getParsedLines(), 0, rawText);
    }

    const lines = rawText.replace(/\r\n/g, "\n").split("\n");
    const maxLineTokens = Math.min(this.options.windowTokens - 4, 480);

    // Find first line index that differs from previously cached raw line string
    let dirtyFrom = 0;
    const minLen = Math.min(lines.length, this._linePackets.length);
    while (dirtyFrom < minLen && this._linePackets[dirtyFrom]._rawLine === lines[dirtyFrom] && !this.options.carryAnsi) {
      dirtyFrom++;
    }

    this._linePackets.length = lines.length;
    let sgrState = null;
    for (let li = dirtyFrom; li < lines.length; li++) {
      const parsed = parseAnsiLine(lines[li], this.options.carryAnsi ? sgrState : null);
      if (this.options.carryAnsi) sgrState = parsed.endState;
      const pkts = encodeParsedLineToPackets(this.engine.tokenizer, parsed, li, {
        paneWidth: this.options.paneWidth,
        dropAnsi: this.options.dropAnsi,
        dropWidth: this.options.dropWidth,
        maxLineTokens,
      });
      pkts._rawLine = lines[li];
      this._linePackets[li] = pkts;
    }

    return this._inferIncremental(rawText);
  }

  async _syncParsedLines(parsedLines, dirtyFrom, rawSource) {
    const maxLineTokens = Math.min(this.options.windowTokens - 4, 480);
    const startLi = Math.max(0, Math.min(dirtyFrom, parsedLines.length));
    this._linePackets.length = parsedLines.length;
    for (let li = startLi; li < parsedLines.length; li++) {
      this._linePackets[li] = encodeParsedLineToPackets(this.engine.tokenizer, parsedLines[li], li, {
        paneWidth: this.options.paneWidth,
        dropAnsi: this.options.dropAnsi,
        dropWidth: this.options.dropWidth,
        maxLineTokens,
      });
    }
    return this._inferIncremental(rawSource);
  }

  async _inferIncremental(rawSource) {
    const myRev = ++this.revision;
    const t0 = performance.now();

    const packets = [];
    for (let li = 0; li < this._linePackets.length; li++) {
      const lp = this._linePackets[li];
      if (!lp) continue;
      for (let k = 0; k < lp.length; k++) packets.push(lp[k]);
    }

    const { windows, totalTokens } = buildPacketWindows(packets, {
      windowTokens: this.options.windowTokens,
      strideTokens: this.options.strideTokens,
      singlePassLimit: this.options.singlePassLimit,
    });

    if (totalTokens === 0) {
      const empty = {
        revision: myRev,
        rawSource,
        linePreds: [],
        rawBlocks: [],
        blocks: [],
        irText: "",
        timingMs: 0,
        inferMs: 0,
        tokenCount: 0,
        windowCount: 0,
        cachedWindows: 0,
        inferredWindows: 0,
      };
      this.lastResult = empty;
      return empty;
    }

    const pktHashes = packets.map((p) => hashPacket(p));
    let totalInferMs = 0;
    let cachedWindows = 0;
    let inferredWindows = 0;
    const windowSlicesList = [];

    for (let wi = 0; wi < windows.length; wi++) {
      const [wStart, wEnd] = windows[wi];
      let winHash = 2166136261 >>> 0;
      for (let pi = wStart; pi < wEnd; pi++) {
        winHash ^= pktHashes[pi];
        winHash = Math.imul(winHash, 16777619) >>> 0;
      }
      const cacheKey = `${wStart}:${wEnd}:${winHash}`;
      const hit = this._windowCache.get(cacheKey);
      if (hit) {
        cachedWindows++;
        // Refresh LRU
        this._windowCache.delete(cacheKey);
        this._windowCache.set(cacheKey, hit);
        windowSlicesList.push(hit);
      } else {
        const inferRes = await this.engine._inferWindow(packets, wStart, wEnd);
        if (myRev !== this.revision) return null; // Stale async update superseded!
        totalInferMs += inferRes.inferMs;
        inferredWindows++;
        const slices = extractWindowPacketSlices(packets, wStart, wEnd, inferRes);
        if (this._windowCache.size >= this.options.maxCachedWindows) {
          const oldest = this._windowCache.keys().next().value;
          this._windowCache.delete(oldest);
        }
        this._windowCache.set(cacheKey, slices);
        windowSlicesList.push(slices);
      }
    }

    if (myRev !== this.revision) return null;
    const linePreds = stitchPacketSlicesToLinePreds(packets, windows, windowSlicesList);
    const decoded = decodeLinePredictionsV2(linePreds, { spanMode: this.options.spanMode, paneWidth: this.options.paneWidth });
    const totalMs = performance.now() - t0;

    const result = {
      revision: myRev,
      rawSource,
      ...decoded,
      irText: formatIRLanguage(decoded.blocks),
      timingMs: totalMs,
      inferMs: totalInferMs,
      tokenCount: totalTokens,
      windowCount: windows.length,
      cachedWindows,
      inferredWindows,
    };
    this.lastResult = result;
    return result;
  }
}
