/**
 * TermPrism Canonical Browser & Node Runtime (v5 Agent-Native IR)
 *
 * Pure ES module (zero external dependencies) providing:
 *   1. Ordered SGR + 256-color / truecolor (fg + bg tint kind + dim gray + hue) + non-SGR CSI / OSC-8 parser (`parseAnsiLine`)
 *   2. Stateful VT100/PTY line-buffer preprocessor (`TerminalPtyBuffer`) for live byte streams
 *   3. LRU-cached pure-JS Byte-Fallback BPE (`ByteBPE`) bit-exact with Python trainers (12/13/16-dim aux features)
 *   4. Lossless oversized-line packet splitting (>479 tokens without silent suffix truncation or fake newlines)
 *   5. 6-head TermPrism IR decoder (`decodeLinePredictionsV2`) with width-gated conservative unwrapping,
 *      lossless visual metadata (`indent`, `hasBg`, `bgKind`, `isDim`, `ansiStyles`), `user_turn` vs `hud`
 *      separation (`transcriptBlocks`, `hudBlocks`, `hud`), and structured sub-types (`list_item`,
 *      `checklist_item`, `divider`, `tool_call`) + deterministic span extractor (`extractSpansDeterministic`)
 *   6. Unlimited-length sliding-window batch runner (`TermPrismEngineV2` / `TermPrismEngine`)
 *   7. Constant-time incremental streaming runner (`TermPrismStream`) bit-exact with batch oracle
 */

export const RUNTIME_VERSION = "6.0.0";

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
export const ROLES_V5 = [...ROLES, "user_turn", "hud"];
export const ROLES_V6 = [...ROLES_V5, "banner"];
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

function classifyRgbBgKind(r, g, b) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  // Neutral grayscale or subtle slate row tint (e.g. #1e2430, #282c34, #333333)
  if (mx - mn < 26) return 1;
  // Subtle cool dark slate (low-saturation navy/slate user-turn banner)
  if (mx <= 68 && mx - mn <= 30 && b >= r && b >= g) return 1;
  return -1; // chromatic (red/green diff highlight, status badge, selection accent)
}

function classify256BgKind(idx) {
  if (idx < 0 || idx > 255) return 0;
  if (idx === 0 || idx === 7 || idx === 8 || idx === 15 || idx >= 232) return 1;
  if (idx < 16) return -1;
  const c = idx - 16;
  const lv = [0, 95, 135, 175, 215, 255];
  const r = lv[Math.floor(c / 36)];
  const g = lv[Math.floor((c % 36) / 6)];
  const b = lv[c % 6];
  return classifyRgbBgKind(r, g, b);
}

function toneToFgHueCat(tone) {
  if (tone === 6) return 0.5; // cyan
  if (tone === 4) return 1.0; // blue
  if (tone === 5) return -1.0; // magenta
  return 0.0;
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
      state.hasBg = 0;
      state.bgKind = 0;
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
      // Extended background color: track hasBg + bgKind without touching fg flags!
      if (i + 2 < codes.length && codes[i + 1] === 5) {
        state.hasBg = 1;
        state.bgKind = classify256BgKind(codes[i + 2]);
        i += 2;
      } else if (i + 4 < codes.length && codes[i + 1] === 2) {
        state.hasBg = 1;
        state.bgKind = classifyRgbBgKind(codes[i + 2], codes[i + 3], codes[i + 4]);
        i += 4;
      }
    } else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) {
      state.hasBg = 1;
      state.bgKind = c === 40 || c === 47 || c === 100 || c === 107 ? 1 : -1;
    } else if (c === 49) {
      state.hasBg = 0;
      state.bgKind = 0;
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
        hasBg: initState.hasBg || 0,
        bgKind: initState.bgKind || 0,
      }
    : { fgRed: 0, fgYellow: 0, fgGc: 0, bd: 0, tone: 0, dimGray: 0, hasBg: 0, bgKind: 0 };

  const chars = [];
  const styles = [];
  const styleCodes = [];
  const bgFlags = [];
  const bgKinds = [];
  const dimGrayFlags = [];
  const fgHueVals = [];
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
      const bg = state.hasBg ? 1 : 0;
      const bgK = state.hasBg ? state.bgKind || 1 : 0;
      const dg = state.dimGray || state.bd === -1 ? 1 : 0;
      const fh = toneToFgHueCat(state.tone);
      if (col < chars.length) {
        chars[col] = ch;
        styles[col] = st;
        styleCodes[col] = sc;
        bgFlags[col] = bg;
        bgKinds[col] = bgK;
        dimGrayFlags[col] = dg;
        fgHueVals[col] = fh;
      } else {
        while (chars.length < col) {
          chars.push(" ");
          styles.push([hasAnsiAnywhere, 0, 0, 0, 0]);
          styleCodes.push(0);
          bgFlags.push(0);
          bgKinds.push(0);
          dimGrayFlags.push(0);
          fgHueVals.push(0);
        }
        chars.push(ch);
        styles.push(st);
        styleCodes.push(sc);
        bgFlags.push(bg);
        bgKinds.push(bgK);
        dimGrayFlags.push(dg);
        fgHueVals.push(fh);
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
        bgFlags.length = Math.min(bgFlags.length, col);
        bgKinds.length = Math.min(bgKinds.length, col);
        dimGrayFlags.length = Math.min(dimGrayFlags.length, col);
        fgHueVals.length = Math.min(fgHueVals.length, col);
      } else if (mode === 2) {
        chars.length = 0;
        styles.length = 0;
        styleCodes.length = 0;
        bgFlags.length = 0;
        bgKinds.length = 0;
        dimGrayFlags.length = 0;
        fgHueVals.length = 0;
        col = 0;
      } else if (mode === 1) {
        for (let k = 0; k < Math.min(col, chars.length); k++) {
          chars[k] = " ";
          styles[k] = [hasAnsiAnywhere, 0, 0, 0, 0];
          styleCodes[k] = 0;
          bgFlags[k] = 0;
          bgKinds[k] = 0;
          dimGrayFlags[k] = 0;
          fgHueVals[k] = 0;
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
    bgFlags,
    bgKinds,
    dimGrayFlags,
    fgHueVals,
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
    this.rows = [
      {
        chars: [],
        styles: [],
        styleCodes: [],
        bgFlags: [],
        bgKinds: [],
        dimGrayFlags: [],
        fgHueVals: [],
        hasAnsi: 0,
        crOverwrites: 0,
      },
    ];
    this.row = 0;
    this.col = 0;
    this.sgr = { fgRed: 0, fgYellow: 0, fgGc: 0, bd: 0, tone: 0, dimGray: 0, hasBg: 0, bgKind: 0 };
    this.pendingEsc = "";
    this.pendingCr = false;
    this.dirtyFromLine = 0;
  }

  _markDirty(r) {
    if (r < this.dirtyFromLine) this.dirtyFromLine = r;
  }

  _ensureRow(r) {
    while (this.rows.length <= r) {
      this.rows.push({
        chars: [],
        styles: [],
        styleCodes: [],
        bgFlags: [],
        bgKinds: [],
        dimGrayFlags: [],
        fgHueVals: [],
        hasAnsi: 0,
        crOverwrites: 0,
      });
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
              cur.bgFlags.length = Math.min(cur.bgFlags.length, this.col);
              cur.bgKinds.length = Math.min(cur.bgKinds.length, this.col);
              cur.dimGrayFlags.length = Math.min(cur.dimGrayFlags.length, this.col);
              cur.fgHueVals.length = Math.min(cur.fgHueVals.length, this.col);
            } else if (mode === 2) {
              cur.chars.length = 0;
              cur.styles.length = 0;
              cur.styleCodes.length = 0;
              cur.bgFlags.length = 0;
              cur.bgKinds.length = 0;
              cur.dimGrayFlags.length = 0;
              cur.fgHueVals.length = 0;
              this.col = 0;
            } else if (mode === 1) {
              for (let k = 0; k < Math.min(this.col, cur.chars.length); k++) {
                cur.chars[k] = " ";
                cur.styles[k] = [1, 0, 0, 0, 0];
                cur.styleCodes[k] = 0;
                cur.bgFlags[k] = 0;
                cur.bgKinds[k] = 0;
                cur.dimGrayFlags[k] = 0;
                cur.fgHueVals[k] = 0;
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
      const bg = this.sgr.hasBg ? 1 : 0;
      const bgK = this.sgr.hasBg ? this.sgr.bgKind || 1 : 0;
      const dg = this.sgr.dimGray || this.sgr.bd === -1 ? 1 : 0;
      const fh = toneToFgHueCat(this.sgr.tone);
      if (this.col < cur.chars.length) {
        cur.chars[this.col] = glyph;
        cur.styles[this.col] = st;
        cur.styleCodes[this.col] = sc;
        cur.bgFlags[this.col] = bg;
        cur.bgKinds[this.col] = bgK;
        cur.dimGrayFlags[this.col] = dg;
        cur.fgHueVals[this.col] = fh;
      } else {
        while (cur.chars.length < this.col) {
          cur.chars.push(" ");
          cur.styles.push([cur.hasAnsi, 0, 0, 0, 0]);
          cur.styleCodes.push(0);
          cur.bgFlags.push(0);
          cur.bgKinds.push(0);
          cur.dimGrayFlags.push(0);
          cur.fgHueVals.push(0);
        }
        cur.chars.push(glyph);
        cur.styles.push(st);
        cur.styleCodes.push(sc);
        cur.bgFlags.push(bg);
        cur.bgKinds.push(bgK);
        cur.dimGrayFlags.push(dg);
        cur.fgHueVals.push(fh);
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
      bgFlags: r.bgFlags,
      bgKinds: r.bgKinds,
      dimGrayFlags: r.dimGrayFlags,
      fgHueVals: r.fgHueVals,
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
const V6_BLOCK_ART_SINGLE_RE = /[\u2580-\u259F]/;

function computeBlockArtDensity(plainChars) {
  let ns = 0;
  let art = 0;
  for (let i = 0; i < plainChars.length; i++) {
    const ch = plainChars[i];
    if (ch === " " || ch === "\t") continue;
    ns++;
    if (V6_BLOCK_ART_SINGLE_RE.test(ch)) art++;
  }
  if (ns === 0 || art === 0) return 0.0;
  return Math.min(1.0, (art / ns) * 3.0);
}

/**
 * Populate cross-line geometric/ANSI context features aux[16..19] for 20-dim v6 models:
 *   16: dist_from_bottom_norm = min(1.0, nonBlankLinesBelow / 8.0)
 *   17: block_art_density     = min(1.0, (blockArtChars / max(1, nonSpaceChars)) * 3.0) (already set per line)
 *   18: prev_line_bg_kind     = +1.0 neutral bg on prev line (>=40% non-space), -1.0 chromatic, 0.0 none
 *   19: blank_gap_above       = 1.0 if lineIdx === 0 or immediately preceding line is blank, else 0.0
 */
export function populateV6ContextFeats(packets, { dropAnsi = false } = {}) {
  if (!packets || packets.length === 0) return packets;
  const firstFeat = packets[0].auxFeats && packets[0].auxFeats[0];
  if (!firstFeat || firstFeat.length < 20) return packets;

  // Group packets by lineIdx (handles multi-chunk lines cleanly)
  const lineGroups = [];
  let curLi = -1;
  for (let pi = 0; pi < packets.length; pi++) {
    const p = packets[pi];
    if (p.lineIdx !== curLi) {
      curLi = p.lineIdx;
      lineGroups.push([p]);
    } else {
      lineGroups[lineGroups.length - 1].push(p);
    }
  }
  const nLines = lineGroups.length;
  const isBlank = new Uint8Array(nLines);
  const lineBgKind = new Float32Array(nLines);
  for (let i = 0; i < nLines; i++) {
    const p0 = lineGroups[i][0];
    const plain = p0.plain || "";
    if (!plain.trim()) {
      isBlank[i] = 1;
      continue;
    }
    if (!dropAnsi && p0.charBgFlags && p0.charBgKinds && p0.plainChars) {
      let ns = 0;
      let neu = 0;
      let chr = 0;
      const chars = p0.plainChars;
      const bgF = p0.charBgFlags;
      const bgK = p0.charBgKinds;
      const len = Math.min(chars.length, bgF.length, bgK.length);
      for (let c = 0; c < len; c++) {
        if (chars[c] === " " || chars[c] === "\t") continue;
        ns++;
        if (bgF[c]) {
          if (bgK[c] < 0) chr++;
          else neu++;
        }
      }
      if (ns > 0 && (neu + chr) / ns >= 0.4) {
        lineBgKind[i] = neu >= chr ? 1.0 : -1.0;
      }
    }
  }

  const nbBelow = new Int32Array(nLines);
  let cnt = 0;
  for (let i = nLines - 1; i >= 0; i--) {
    nbBelow[i] = cnt;
    if (!isBlank[i]) cnt++;
  }

  for (let i = 0; i < nLines; i++) {
    const distBot = Math.min(1.0, nbBelow[i] / 8.0);
    const prevBg = i > 0 ? lineBgKind[i - 1] : 0.0;
    const gapAbove = i === 0 || isBlank[i - 1] === 1 ? 1.0 : 0.0;
    const grp = lineGroups[i];
    for (let k = 0; k < grp.length; k++) {
      const af = grp[k].auxFeats;
      for (let ti = 0; ti < af.length; ti++) {
        const f = af[ti];
        if (f && f.length >= 20) {
          f[16] = distBot;
          f[18] = prevBg;
          f[19] = gapAbove;
        }
      }
    }
  }
  return packets;
}

export function encodeParsedLineToPackets(
  tokenizer,
  parsed,
  lineIdx,
  { paneWidth = null, dropAnsi = false, dropWidth = false, maxLineTokens = 480, auxDim = 12 } = {}
) {
  const hasWidth = paneWidth !== null && paneWidth > 0 && !dropWidth ? 1.0 : 0.0;
  const wRef = hasWidth ? Number(paneWidth) : 80.0;
  const {
    plain,
    plainChars,
    styles,
    styleCodes = null,
    bgFlags = null,
    bgKinds = null,
    dimGrayFlags = null,
    fgHueVals = null,
    crOverwrites = 0,
  } = parsed;
  const lineStyleCodes = dropAnsi ? null : styleCodes;
  const lineBgFlags = dropAnsi ? null : bgFlags;
  const lineBgKinds = dropAnsi ? null : bgKinds;
  const lineDimGrayFlags = dropAnsi ? null : dimGrayFlags;
  const lineFgHueVals = dropAnsi ? null : fgHueVals;
  const wantBgFeat = auxDim >= 13;
  const wantV5AnsiFeats = auxDim >= 16;
  const wantV6ContextFeats = auxDim >= 20;
  const blockArtDensity = wantV6ContextFeats ? computeBlockArtDensity(plainChars) : 0.0;
  const lineLen = plainChars.length;
  let indent = 0;
  while (indent < lineLen && plainChars[indent] === " ") indent++;
  const indentRatio = Math.min(indent / 16.0, 2.0);
  const lenRatio = Math.min(lineLen / wRef, 2.0);

  const enc = tokenizer.encodeLineWithOffsets(plainChars, plain);
  const maxContent = Math.max(16, maxLineTokens - 1);
  const packets = [];

  if (enc.length === 0) {
    const emptyFeat = [lenRatio, lenRatio, lenRatio, hasWidth, indentRatio, 1.0, 1.0, 0, 0, 0, 0, 0];
    if (wantBgFeat) emptyFeat.push(0);
    if (wantV5AnsiFeats) emptyFeat.push(0, 0, 0);
    if (wantV6ContextFeats) emptyFeat.push(1.0, 0.0, 0.0, 0.0);
    packets.push({
      lineIdx,
      chunkIdx: 0,
      isFinalChunk: true,
      plain,
      plainChars,
      charStyleCodes: lineStyleCodes,
      charBgFlags: lineBgFlags,
      charBgKinds: lineBgKinds,
      charDimGrayFlags: lineDimGrayFlags,
      crOverwrites,
      tokenIds: [NL_ID],
      auxFeats: [emptyFeat],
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
      const bg = !dropAnsi && lineBgFlags && c0 < lineBgFlags.length ? (lineBgFlags[c0] ? 1 : 0) : 0;
      const dg = !dropAnsi && lineDimGrayFlags && c0 < lineDimGrayFlags.length ? (lineDimGrayFlags[c0] ? 1 : 0) : 0;
      const fh = !dropAnsi && lineFgHueVals && c0 < lineFgHueVals.length ? lineFgHueVals[c0] || 0 : 0;
      const bk = !dropAnsi && lineBgKinds && c0 < lineBgKinds.length ? lineBgKinds[c0] || 0 : 0;
      tokenIds.push(tid);
      const feat = [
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
      ];
      if (wantBgFeat) feat.push(bg);
      if (wantV5AnsiFeats) feat.push(dg, fh, bk);
      if (wantV6ContextFeats) feat.push(1.0, blockArtDensity, 0.0, 0.0);
      auxFeats.push(feat);
      charSpans.push([c0, c1]);
    }

    if (isFinalChunk) {
      const lastSt =
        dropAnsi || styles.length === 0 ? [0, 0, 0, 0, 0] : styles[styles.length - 1];
      const lastBg =
        !dropAnsi && lineBgFlags && lineBgFlags.length > 0 ? (lineBgFlags[lineBgFlags.length - 1] ? 1 : 0) : 0;
      const lastDg =
        !dropAnsi && lineDimGrayFlags && lineDimGrayFlags.length > 0
          ? lineDimGrayFlags[lineDimGrayFlags.length - 1]
            ? 1
            : 0
          : 0;
      const lastFh =
        !dropAnsi && lineFgHueVals && lineFgHueVals.length > 0 ? lineFgHueVals[lineFgHueVals.length - 1] || 0 : 0;
      const lastBk =
        !dropAnsi && lineBgKinds && lineBgKinds.length > 0 ? lineBgKinds[lineBgKinds.length - 1] || 0 : 0;
      tokenIds.push(NL_ID);
      const nlFeat = [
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
      ];
      if (wantBgFeat) nlFeat.push(lastBg);
      if (wantV5AnsiFeats) nlFeat.push(lastDg, lastFh, lastBk);
      if (wantV6ContextFeats) nlFeat.push(1.0, blockArtDensity, 0.0, 0.0);
      auxFeats.push(nlFeat);
      charSpans.push([lineLen, lineLen]);
    }

    packets.push({
      lineIdx,
      chunkIdx,
      isFinalChunk,
      plain,
      plainChars,
      charStyleCodes: lineStyleCodes,
      charBgFlags: lineBgFlags,
      charBgKinds: lineBgKinds,
      charDimGrayFlags: lineDimGrayFlags,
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
  { paneWidth = null, dropAnsi = false, dropWidth = false, maxLineTokens = 480, carryAnsi = false, auxDim = 12 } = {}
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
      auxDim,
    });
    for (const p of linePkts) packets.push(p);
  }
  if (auxDim >= 20) populateV6ContextFeats(packets, { dropAnsi });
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
  const hasBorderLine = rawLines.some((l) => BORDER_RE.test(l));
  const looksPipeBox =
    pipeLines.length >= 2 &&
    (pipeLines.every((l) => /^\s*[│║|]/.test(l) || (l.match(/[│║|]/g) || []).length >= 2) ||
      (hasBorderLine && pipeLines.every((l) => /[│║|]/.test(l))));

  let parsedRows = null;
  let hasHeaderRule = false;
  let headerRowCount = 0;

  if (looksPipeBox) {
    // Detect outer borders at the table level (after removing common table indentation)
    // so borderless-outer wrapped continuation rows ("          │      │ cont...") do not
    // lose column 0's delimiter when trimmed.
    const minIndent = Math.min(...rawLines.map((l) => l.length - l.trimStart().length));
    const hasLeftBorder = pipeLines.every((l) => /^[│║|]/.test(l.slice(minIndent)));
    const hasRightBorder = pipeLines.every((l) => /[│║|]\s*$/.test(l));

    const out = [];
    const outRaw = [];
    const rowAfterBorder = [];
    let seenData = 0;
    let pendingBorder = false;
    for (const l of rawLines) {
      if (BORDER_RE.test(l)) {
        if (seenData >= 1 && seenData <= 3 && !hasHeaderRule) {
          hasHeaderRule = true;
          headerRowCount = seenData;
        }
        if (seenData > 0) pendingBorder = true;
        continue;
      }
      let inner = l.slice(minIndent);
      if (hasLeftBorder) inner = inner.replace(/^[│║|]/, "");
      if (hasRightBorder) inner = inner.replace(/[│║|]\s*$/, "");
      const rawCells = inner.split(/[│║|]/);
      const cells = rawCells.map((c) => c.trim());
      out.push(cells);
      outRaw.push(rawCells);
      rowAfterBorder.push(pendingBorder);
      pendingBorder = false;
      seenData++;
    }
    const cols = out[0] ? out[0].length : 0;
    if (cols >= 2 && out.length >= 2 && out.every((r) => r.length === cols)) {
      const joinCell = (prev, next) => {
        if (!next) return prev;
        if (!prev) return next;
        if (prev.endsWith("-") && /^[a-z]/.test(next)) return prev + next;
        return `${prev} ${next}`;
      };

      // Fold multi-line wrapped header rows above the header rule if present
      const hdrCount = hasHeaderRule ? headerRowCount : 0;
      const mergedHeader =
        hdrCount > 1
          ? out.slice(0, hdrCount).reduce((acc, r) => acc.map((v, c) => joinCell(v, r[c])))
          : hdrCount === 1
            ? [...out[0]]
            : null;

      // Fold wrapped-cell continuation data rows onto their preceding logical row
      const dataStart = hdrCount;
      const mergedData = [];
      let prevRaw = null;
      for (let i = dataStart; i < out.length; i++) {
        const cells = out[i];
        const rawCells = outRaw[i];
        const hasAnyContent = cells.some((c) => c.length > 0);
        if (!hasAnyContent) continue;

        let shouldFold = false;
        if (mergedData.length > 0 && !rowAfterBorder[i]) {
          const prevRow = mergedData[mergedData.length - 1];
          const isEmptyCol0 = cells[0].length === 0;
          const hasEmptyMiddle =
            cols >= 3 &&
            cells.slice(1, cols - 1).every((c) => c.length === 0) &&
            cells[cols - 1].length > 0;
          const prevRaw0 = prevRaw ? prevRaw[0] || "" : "";
          const prevCol0Flush =
            prevRaw0.trim().length > 0 && prevRaw0.length - prevRaw0.trimEnd().length <= 1;
          const col0LooksCont =
            /^[/,&)+—–-]/.test(cells[0]) ||
            (/^[a-z]/.test(cells[0]) && prevRow[0].length > 0 && !/[.!?]$/.test(prevRow[0]));

          if (isEmptyCol0 || (hasEmptyMiddle && (prevCol0Flush || col0LooksCont))) {
            shouldFold = true;
          }
        }

        if (shouldFold) {
          const target = mergedData[mergedData.length - 1];
          for (let c = 0; c < cols; c++) {
            target[c] = joinCell(target[c], cells[c]);
          }
          prevRaw = rawCells;
        } else {
          mergedData.push([...cells]);
          prevRaw = rawCells;
        }
      }

      if (mergedHeader && mergedData.length >= 1) {
        parsedRows = [mergedHeader, ...mergedData];
      } else if (!mergedHeader && mergedData.length >= 2) {
        parsedRows = mergedData;
      }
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

    const canMergeBanner =
      isConsecutive &&
      prev.role === "banner" &&
      b.role === "banner" &&
      !prev.supersededChars &&
      !b.supersededChars &&
      !b.timestamp &&
      !b.source;

    if (canMergeTable || canMergeCode || canMergeError || canMergeBanner) {
      if (canMergeBanner) {
        prev.preformatted = true;
      }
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
      prev.hasBg = Boolean(prev.hasBg || b.hasBg);
      if (prev.bgKind !== "chromatic") {
        if (b.bgKind === "chromatic") prev.bgKind = "chromatic";
        else if (b.bgKind === "neutral") prev.bgKind = "neutral";
      }
      prev.isDim = Boolean(prev.isDim && b.isDim);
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

const TOOL_KIND_READ_RE = /^(?:read|view|inspect|inspected|open|opened|cat|list|listed|ls|load|loaded|fetch|fetched|webfetch|check|checked|stat|head|tail|show)$/i;
const TOOL_KIND_RUN_RE = /^(?:ran|run|bash|shell|exec|execute|executed|test|tested|build|built|command|cmd|terminal|eval|pytest|cargo|npm|node|python|git)$/i;
const TOOL_KIND_EDIT_RE = /^(?:edit|edited|write|wrote|update|updated|create|created|delete|deleted|remove|removed|patch|patched|modify|modified|multiedit|notebookedit|apply|applied|rename|renamed|replace|replaced)$/i;
const TOOL_KIND_SEARCH_RE = /^(?:search|searched|grep|glob|find|found|explore|explored|websearch|lookup|query|rg|ripgrep|ripgrep_search)$/i;

const ACTION_SUMMARY_META_RE = /^(?:…|\.{3})\s*(\d+)\s+more\s+(?:actions?|steps?|items?|lines?|files?|tools?|edits?|matches?|results?)\b/i;
const EXPAND_HINT_META_RE = /^\((?:ctrl\+[a-z]|esc\b|tab\b|shift\+tab\b)[^)]{0,40}\)$/i;
const LABELED_DIVIDER_META_RE = /^(?:[─━═┄┅┈┉╌╍]{2,}\s+(.+?)\s+[─━═┄┅┈┉╌╍]{2,}|-{3,}\s+([A-Za-z0-9].+?)\s+-{3,})$/;
const CHECKLIST_ITEM_META_RE = /^((?:[└├│╰╭][─━]?\s*)+)?(✓|✔|☑|✅|●|◉|◐|◑|⏳|🔄|○|◎|☐|□|✗|✘|✕|❌|\[[ xX~-]\])\s+(.+)$/;
const LIST_ITEM_META_RE = /^([•▪◦‣⁃*-]|(?:\d{1,3})[.)])\s+(.+)$/;
const TOOL_VERB_HEAD_RE = /^(?:[●•⏺◆◇⚡▶]\s+|Tool:\s*)?(Read|Ran|Run|Edit|Edited|Write|Wrote|Create|Created|Update|Updated|Delete|Deleted|Search|Searched|Grep|Glob|Bash|Shell|Fetch|Fetched|List|Listed|Inspect|Inspected|Check|Checked|Explore|Explored|Task|Agent|WebSearch|WebFetch|MultiEdit|NotebookEdit|MCP|View|Open|Patch|Apply)\b/i;

function classifyToolKind(verb) {
  if (!verb) return "other";
  if (TOOL_KIND_READ_RE.test(verb)) return "read";
  if (TOOL_KIND_RUN_RE.test(verb)) return "run";
  if (TOOL_KIND_EDIT_RE.test(verb)) return "edit";
  if (TOOL_KIND_SEARCH_RE.test(verb)) return "search";
  return "other";
}

function parseToolCallMeta(text) {
  const t = text.trim();
  if (!t) return null;
  const sm = ACTION_SUMMARY_META_RE.exec(t);
  if (sm) {
    return { kind: "summary", verb: "more", detail: t, count: parseInt(sm[1], 10) };
  }
  if (EXPAND_HINT_META_RE.test(t)) {
    return { kind: "summary", verb: "expand", detail: t, count: null };
  }
  const stripped = t.replace(/^(?:[●•⏺◆◇⚡▶]\s+|Tool:\s*)/i, "").trim();
  const counted = /^([A-Za-z][A-Za-z0-9_-]*)\s+(\d+)\s+([A-Za-z][A-Za-z0-9_-]*)(?:\s*\((.+)\)|\s*:\s*(.+)|\s+(.*))?$/.exec(
    stripped
  );
  if (counted) {
    const verb = counted[1];
    const count = parseInt(counted[2], 10);
    const detail = (counted[4] || counted[5] || counted[6] || `${counted[2]} ${counted[3]}`).trim();
    return { kind: classifyToolKind(verb), verb, detail, count };
  }
  const callParen = /^([A-Za-z][A-Za-z0-9_.-]*)\((.*)\)$/.exec(stripped);
  if (callParen) {
    const verb = callParen[1];
    return { kind: classifyToolKind(verb), verb, detail: callParen[2].trim(), count: null };
  }
  const verbArg = /^([A-Za-z][A-Za-z0-9_.-]*)(?::\s*|\s+)(.*)$/.exec(stripped);
  if (verbArg) {
    const verb = verbArg[1];
    return { kind: classifyToolKind(verb), verb, detail: verbArg[2].trim(), count: null };
  }
  return { kind: classifyToolKind(stripped), verb: stripped, detail: "", count: null };
}

function parseChecklistMeta(text) {
  const m = CHECKLIST_ITEM_META_RE.exec(text.trim());
  if (!m) return null;
  const treePrefix = m[1] ? m[1].trim() : null;
  const marker = m[2];
  const body = m[3].trim();
  let state = "pending";
  let ambiguous = false;
  if (marker === "✓" || marker === "✔" || marker === "☑" || marker === "✅" || marker === "[x]" || marker === "[X]") {
    state = "done";
  } else if (marker === "✗" || marker === "✘" || marker === "✕" || marker === "❌") {
    state = "failed";
  } else if (marker === "◐" || marker === "◑" || marker === "⏳" || marker === "🔄" || marker === "[~]") {
    state = "active";
  } else if (marker === "●" || marker === "◉") {
    state = "active";
    ambiguous = !treePrefix;
  } else if (marker === "○" || marker === "◎") {
    state = "pending";
    ambiguous = !treePrefix;
  } else {
    state = "pending";
  }
  return { state, marker, treePrefix, body, ambiguous, level: 0 };
}

function parseListItemMeta(text) {
  const m = LIST_ITEM_META_RE.exec(text.trim());
  if (!m) return null;
  const marker = m[1];
  return {
    marker,
    ordered: /^\d/.test(marker),
    level: 0,
  };
}

function parseDividerMeta(text) {
  const t = text.trim();
  if (/^(?:---|\+\+\+)\s+(?:[ab]\/|\/dev\/null)/.test(t)) return null;
  const m = LABELED_DIVIDER_META_RE.exec(t);
  if (!m) return null;
  const label = (m[1] || m[2] || "").trim();
  if (!label || !/[A-Za-z0-9]/.test(label)) return null;
  return { label };
}

function parseHudSummary(hudBlocks) {
  if (!hudBlocks || hudBlocks.length === 0) return null;
  let composerText = null;
  const hints = [];
  const statusLines = [];
  let activeSteps = null;
  const HINT_RE = /\b(?:esc to cancel|shift\+tab|ctrl\+[a-z]|tab to|\? for shortcuts|enter to send|alt\+[a-z])\b/i;
  const STEP_RE = /(\d+)\s*\/\s*(\d+)\s+steps?\b/i;

  for (const b of hudBlocks) {
    const t = (b.text || "").trim();
    if (!t) continue;
    const cm = /^[>❯›](?:\s*(.*))?$/.exec(t);
    if (cm && composerText === null) {
      composerText = (cm[1] || "").trim();
      continue;
    }
    const sm = STEP_RE.exec(t);
    if (sm && activeSteps === null) {
      activeSteps = {
        completed: parseInt(sm[1], 10),
        total: parseInt(sm[2], 10),
        label: t,
      };
      continue;
    }
    if (HINT_RE.test(t)) {
      hints.push(t);
    } else {
      statusLines.push(t);
    }
  }
  return { composerText, hints, statusLines, activeSteps };
}

const SHELL_PROMPT_LINE_RE =
  /^\s*(?:\([^)]+\)\s+)?[A-Za-z0-9._-]+@[A-Za-z0-9._-]+(?::[^\s%$#>]+|\s+[^\s%$#>]+)?\s*[%$#]\s+\S/;
const BLOCK_ART_CHAR_RE = /[▀▁▂▃▄▅▆▇█▉▊▋▌▍▎▏▐░▒▓▖▗▘▙▚▛▜▝▞▟]/g;
const PROGRESS_BAR_GUARD_RE = /%\||it\/s\]|s\/it\]|\b\d{1,3}%\s*(?:\||\[|$)|\b\d+\/\d+\s*\[/;
const CLI_LIFECYCLE_LINE_RE =
  /^\s*(?:Resume with -c\b|Auto is now the default agent mode\b|Press Shift\+Tab\b|esc to dismiss\b|agy --conversation=)/i;

function isBlockArtLine(plain) {
  if (!plain || PROGRESS_BAR_GUARD_RE.test(plain)) return false;
  const matches = plain.match(BLOCK_ART_CHAR_RE);
  return Boolean(matches && matches.length >= 2);
}

function enrichStructuredSubtypes(blocks, effectiveIrVersion) {
  // Pass 1: identify unambiguous checklist items, labeled dividers, action summaries, and tool calls.
  const isStrongChecklist = new Uint8Array(blocks.length);
  const candidateChecklist = new Array(blocks.length).fill(null);
  const EXPLICIT_TOOL_CALL_RE = /^[●•⏺◆◇⚡▶]\s+[A-Za-z][A-Za-z0-9_.-]*(?:\(|\s+\d+\s+[A-Za-z])/;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.role === "user_turn") {
      b.promptKind = "agent";
      continue;
    }
    if (b.role === "prompt") {
      b.promptKind = SHELL_PROMPT_LINE_RE.test(b.text) ? "shell" : "agent";
    }
    if (b.role === "banner") {
      b.preformatted = true;
      continue;
    }
    if (b.role === "code_diff" || b.role === "table" || b.role === "blank" || b.role === "hud") {
      continue;
    }
    const divMeta = parseDividerMeta(b.text);
    if (divMeta) {
      b.divider = divMeta;
      if (effectiveIrVersion >= 5) {
        b.baseRole = b.role;
        b.role = "divider";
        b.collapse = false;
      }
      continue;
    }
    if (b.role === "chrome") {
      continue;
    }
    const isThoughtHeader = /^\s*[○◦◌]\s+(?:Thought|Thinking|Reasoning)\b/i.test(b.text);
    if (b.role !== "thought" || !isThoughtHeader) {
      const cm = parseChecklistMeta(b.text);
      if (cm) {
        // Never misclassify an explicit parenthesized/counted tool call (`● Read(...)`, `● Ran 2 commands`) as checklist
        const looksLikeExplicitTool = cm.ambiguous && EXPLICIT_TOOL_CALL_RE.test(b.text.trim());
        if (!looksLikeExplicitTool) {
          candidateChecklist[i] = cm;
          if (!cm.ambiguous) {
            isStrongChecklist[i] = 1;
          }
        }
      }
    }
  }

  // Pass 2: promote strong checklist items and ambiguous `●`/`○` items connected to a checklist run.
  const acceptedChecklist = new Uint8Array(blocks.length);
  for (let i = 0; i < blocks.length; i++) {
    if (isStrongChecklist[i] === 1) acceptedChecklist[i] = 1;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < blocks.length; i++) {
      if (acceptedChecklist[i] === 1 || !candidateChecklist[i]) continue;
      if (
        (i > 0 && acceptedChecklist[i - 1] === 1) ||
        (i + 1 < blocks.length && acceptedChecklist[i + 1] === 1)
      ) {
        acceptedChecklist[i] = 1;
        changed = true;
      }
    }
  }
  for (let i = 0; i < blocks.length; i++) {
    if (acceptedChecklist[i] !== 1) continue;
    const cm = candidateChecklist[i];
    if (!cm) continue;
    const b = blocks[i];
    b.checklistItem = {
      state: cm.state,
      marker: cm.marker,
      treePrefix: cm.treePrefix,
      level: 0,
    };
    if (effectiveIrVersion >= 5) {
      b.baseRole = b.role;
      b.role = "checklist_item";
      b.collapse = false;
    }
  }

  // Pass 3: structured tool_call metadata + action summaries (`… 18 more actions`) + list_item metadata.
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.checklistItem || b.divider) continue;
    if (b.role === "tool_call") {
      const tc = parseToolCallMeta(b.text);
      if (tc) b.toolCall = tc;
      continue;
    }
    if (b.role === "prose" && (ACTION_SUMMARY_META_RE.test(b.text.trim()) || EXPAND_HINT_META_RE.test(b.text.trim()))) {
      const tc = parseToolCallMeta(b.text);
      if (tc) {
        b.toolCall = tc;
        if (effectiveIrVersion >= 5) {
          b.baseRole = b.role;
          b.role = "tool_call";
        }
      }
      continue;
    }
    if (b.role === "prose") {
      const lm = parseListItemMeta(b.text);
      if (lm) {
        b.listItem = lm;
        if (effectiveIrVersion >= 5) {
          b.baseRole = b.role;
          b.role = "list_item";
        }
      }
    }
  }

  // Pass 4: compute nested hierarchy `level` (0, 1, 2...) from `indent` across contiguous list/checklist runs.
  const indentStack = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const target = b.checklistItem || b.listItem;
    if (!target) {
      indentStack.length = 0;
      continue;
    }
    const ind = typeof b.indent === "number" ? b.indent : 0;
    while (indentStack.length > 0 && indentStack[indentStack.length - 1] > ind) {
      indentStack.pop();
    }
    if (indentStack.length === 0 || indentStack[indentStack.length - 1] < ind) {
      indentStack.push(ind);
    }
    target.level = indentStack.length - 1;
  }
}

/**
 * Decode stitched per-line 6-head predictions into structured lossless TermPrism IR (v4 / v5 Agent-Native IR).
 * @param {Array} linePreds
 * @param {{ spanMode?: "auto" | "deterministic" | "neural", paneWidth?: number | null, irVersion?: "auto" | 4 | 5 }} [opts]
 */
export function decodeLinePredictionsV2(
  linePreds,
  { spanMode = "auto", paneWidth = null, irVersion = "auto" } = {}
) {
  let detectedRoles = ROLES.length;
  for (let i = 0; i < linePreds.length; i++) {
    const lp = linePreds[i];
    if (lp.roleId >= ROLES_V5.length) {
      detectedRoles = ROLES_V6.length;
      break;
    }
    if (lp.roleId >= ROLES.length) {
      detectedRoles = Math.max(detectedRoles, ROLES_V5.length);
    }
    if (lp.charRoleVecs) {
      for (let c = 0; c < lp.charRoleVecs.length; c++) {
        if (lp.charRoleVecs[c] && lp.charRoleVecs[c].length >= ROLES_V6.length) {
          detectedRoles = ROLES_V6.length;
          break;
        }
        if (lp.charRoleVecs[c] && lp.charRoleVecs[c].length > ROLES.length) {
          detectedRoles = Math.max(detectedRoles, ROLES_V5.length);
        }
      }
      if (detectedRoles >= ROLES_V6.length) break;
    }
  }
  const numRoles = detectedRoles;
  const roleNames =
    numRoles >= ROLES_V6.length ? ROLES_V6 : numRoles > ROLES.length ? ROLES_V5 : ROLES;
  const effectiveIrVersion =
    irVersion === "auto" ? (numRoles >= ROLES_V6.length ? 6 : numRoles >= ROLES_V5.length ? 5 : 4) : irVersion;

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
  const BARE_EMPTY_PROMPT_RE = /^\s*[>❯›]\s*$/;
  const LIST_ITEM_START_RE = /^\s*(?:[•●▪◦‣⁃]\s+\S|[-*]\s+\S|\d{1,3}[.)]\s+\S)/;
  const CHECKLIST_LINE_START_RE = /^\s*(?:(?:[└├│╰╭][─━]?\s*)+)?(?:[✓✔☑✅●◉◐◑⏳🔄○◎☐□✗✘✕❌]|\[[ xX~-]\])\s+\S/;
  const TREE_LINE_START_RE = /^\s*(?:[└├│╰╭][─━]?\s|\|─\s)/;
  const HUD_HINT_LINE_RE =
    /^\s*(?:esc\s+to\s+(?:cancel|interrupt|abort)|shift\+tab\b|ctrl\+[a-z]\b|\?\s+for\s+shortcuts|tab\s+to\b|auto\s*[·•|]|bypass\s+permissions|accept\s+edits\b|plan\s+mode\b)/i;
  const HUD_STATUS_FOOTER_RE =
    /(?:\besc\s+to\s+(?:cancel|interrupt)\b|\bshift\+tab\b|\?\s+for\s+shortcuts|\bcontext\s+(?:left|used)\b|\brelay\s+v\d+\b|\bagy\s*[·•|]|\bauto\s*[·•|]\s*[A-Za-z]|\b\d+%\s+(?:context|quota|left)\b|\bbypass\s+permissions\b)/i;
  const STEP_COUNTER_LINE_RE = /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◑◒◓•●○]\s+)?\d+\s*\/\s*\d+\s+steps?\b/i;
  const MD_HEADING_START_RE = /^\s*#{1,6}\s+\S/;
  const THOUGHT_LINE_START_RE = /^\s*[○◦◌]\s+Thought(?:\s+for\s+\d+(?:\.\d+)?(?:ms|s|m|h)\b|\b)/;
  const MID_DECIMAL_TAIL_RE = /\d\.$/;
  const MID_DECIMAL_CONT_PAREN_RE = /^\d+[^\s()]*\)/;
  const MID_DECIMAL_CONT_UNIT_RE =
    /^\d+(?:ms|us|ns|s|%|MB|GB|kB|KB|MiB|GiB|CU|it\/s|s\/it|tok\/s|x|×)(?=$|[\s,.;:)\]}])/;
  const hasUnclosedParen = (str) => {
    let depth = 0;
    for (let k = 0; k < str.length; k++) {
      if (str[k] === "(") depth++;
      else if (str[k] === ")" && depth > 0) depth--;
    }
    return depth > 0;
  };

  const nLines = linePreds.length;
  const inFence = new Uint8Array(nLines);
  const fenceStartLines = new Uint8Array(nLines);
  const fenceEndLines = new Uint8Array(nLines);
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
        fenceStartLines[i] = 1;
      } else if (tok[0] === openFenceChar && tok.length >= openFenceLen && linePreds[i].plain.trim() === tok) {
        inFence[i] = 1;
        fenceEndLines[i] = 1;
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

  // Precompute trailing non-blank counts so composer/HUD invariants stay scoped to bottom chrome zone.
  const trailingNonBlankAfter = new Int32Array(nLines);
  let nbAfter = 0;
  for (let i = nLines - 1; i >= 0; i--) {
    trailingNonBlankAfter[i] = nbAfter;
    if (linePreds[i].plain.trim().length > 0) nbAfter++;
  }
  const isInComposerZone = (bottomIdx) => trailingNonBlankAfter[bottomIdx] <= 6;
  const isInBottomHudZone = (idx) => trailingNonBlankAfter[idx] <= 8;

  // Helper to inspect line background fill and tint kind (neutral dark/slate vs chromatic diff/badge).
  const getLineBgInfo = (lp) => {
    const bg = lp.charBgFlags;
    const bk = lp.charBgKinds;
    if (!bg || bg.length === 0) return { hasBg: false, bgKind: "none" };
    let nonSpace = 0;
    let nonSpaceBg = 0;
    let neutralBg = 0;
    let chromaticBg = 0;
    for (let c = 0; c < lp.plainChars.length && c < bg.length; c++) {
      if (lp.plainChars[c] !== " " && lp.plainChars[c] !== "\t") {
        nonSpace++;
        if (bg[c]) {
          nonSpaceBg++;
          const kind = bk && c < bk.length ? bk[c] : 1;
          if (kind === -1) chromaticBg++;
          else neutralBg++;
        }
      }
    }
    if (nonSpace === 0 || nonSpaceBg * 2 < nonSpace) return { hasBg: false, bgKind: "none" };
    return { hasBg: true, bgKind: chromaticBg > neutralBg ? "chromatic" : "neutral" };
  };

  // Pre-join structural guards.
  const forcedRole = new Array(nLines).fill(null);
  const forceBreakBefore = new Uint8Array(nLines);
  const forceBreakAfter = new Uint8Array(nLines);

  // 1. Paired near-pane-width TUI composer rails in the bottom composer zone.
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
          const composerTargetRole = effectiveIrVersion >= 5 ? "hud" : "prompt";
          for (let idx = 0; idx < innerNonBlank.length; idx++) {
            const k = innerNonBlank[idx];
            forcedRole[k] = composerTargetRole;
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

  // 2. Standalone wide Unicode horizontal dividers (bare chrome rails) and labeled dividers.
  for (let i = 0; i < nLines; i++) {
    if (forcedRole[i] || inFence[i] || inDiff[i] || isTableNeighbor(i)) continue;
    const r = getRuleInfo(linePreds[i].plain);
    if (r && isNearPaneWidthRule(r)) {
      forcedRole[i] = "chrome";
      forceBreakBefore[i] = 1;
      forceBreakAfter[i] = 1;
    } else if (parseDividerMeta(linePreds[i].plain)) {
      forceBreakBefore[i] = 1;
      forceBreakAfter[i] = 1;
    }
  }

  // 3. Fenced-code & unified-diff preservation invariant:
  // Inside markdown code fences, always keep lines as `code_diff` so embedded examples of
  // `○ Thought`, `> prompt`, or `✓ checklist` never leak out as fake blocks/widgets!
  for (let i = 0; i < nLines; i++) {
    if (inFence[i] && !forcedRole[i]) {
      forcedRole[i] = "code_diff";
      if (fenceStartLines[i]) forceBreakBefore[i] = 1;
      if (fenceEndLines[i]) forceBreakAfter[i] = 1;
    } else if (inDiff[i] && !forcedRole[i]) {
      const lp = linePreds[i];
      if (lp.role === "chrome" || lp.charAct.some((a) => a === ACT_STRIP_CHROME)) {
        forcedRole[i] = "code_diff";
      }
    }
  }

  // 3b. Contiguous Unicode block-art / ASCII splash banner preservation:
  // Preserve leading & internal whitespace verbatim and never let splash metadata (e.g. model name)
  // fragment into `thought` or trimmed `prose`.
  const bannerTargetRole = effectiveIrVersion >= 5 ? "banner" : "code_diff";
  for (let i = 0; i < nLines; i++) {
    if (forcedRole[i] || inFence[i] || inDiff[i] || isTableLine(i)) continue;
    if (!isBlockArtLine(linePreds[i].plain)) continue;
    let end = i;
    while (
      end + 1 < nLines &&
      !forcedRole[end + 1] &&
      !inFence[end + 1] &&
      !inDiff[end + 1] &&
      !isTableLine(end + 1) &&
      isBlockArtLine(linePreds[end + 1].plain)
    ) {
      end++;
    }
    if (end > i) {
      for (let k = i; k <= end; k++) {
        forcedRole[k] = bannerTargetRole;
        forceBreakBefore[k] = 1;
        forceBreakAfter[k] = 1;
      }
      i = end;
    }
  }

  // 3c. Deterministic 2D table-run guard:
  // Anchor on unambiguous multi-column table separators (`─┼─`, `─┬─`, `═╬═`, `+---+---+`, or
  // Markdown `| --- | --- |`) flanked by column-aligned pipe/box rows (`│`/`║`/`|`) and promote
  // the entire contiguous table run to `role = "table"` (preventing borderless-outer wrapped
  // tables from shattering into `prose`/`chrome`/`error`/`code_diff`). Rich boxed tracebacks
  // (`╭──╮ / │ 236 │ ... │ / ╰──╯`) have zero internal column junctions (`┼`/`┬`/`┴`), so they
  // are never mispromoted.
  const UNICODE_TABLE_JUNCTION_RE = /[┼┬┴╬╦╩]/;
  const ASCII_GRID_SEP_RE = /^\s*\+(?:[-=]{2,}\+){2,}\s*$/;
  const getPipeCols = (s) => {
    const cols = [];
    const cps = Array.from(s);
    for (let c = 0; c < cps.length; c++) {
      if (cps[c] === "│" || cps[c] === "║" || cps[c] === "|") cols.push(c);
    }
    return cols;
  };
  const getTableSepSpec = (s) => {
    if (TABLE_BORDER_LINE_RE.test(s) && UNICODE_TABLE_JUNCTION_RE.test(s) && /[─═━-]/.test(s)) {
      const jCols = [];
      const cps = Array.from(s);
      for (let c = 0; c < cps.length; c++) {
        if (/[┼┬┴╬╦╩├┤┌┐└┘╠╣╔╗╚╝]/.test(cps[c])) jCols.push(c);
      }
      return { kind: "unicode", jCols, minPipes: Math.max(1, jCols.length - 1) };
    }
    if (ASCII_GRID_SEP_RE.test(s)) {
      const jCols = [];
      const cps = Array.from(s);
      for (let c = 0; c < cps.length; c++) {
        if (cps[c] === "+") jCols.push(c);
      }
      return { kind: "ascii_grid", jCols, minPipes: Math.max(2, jCols.length - 1) };
    }
    if (MD_TABLE_SEP_RE.test(s)) {
      const pipes = (s.match(/\|/g) || []).length;
      return { kind: "md", jCols: [], minPipes: Math.max(1, pipes - 1) };
    }
    return null;
  };
  const matchesTableRunLine = (idx, spec) => {
    if (idx < 0 || idx >= nLines) return false;
    if (forcedRole[idx] || inFence[idx] || inDiff[idx]) return false;
    const s = linePreds[idx].plain;
    if (s.trim().length === 0) return false;
    if (TABLE_BORDER_LINE_RE.test(s) && (UNICODE_TABLE_JUNCTION_RE.test(s) || /[┌┐└┘├┤╔╗╚╝╠╣+]/.test(s))) {
      return true;
    }
    if (MD_TABLE_SEP_RE.test(s)) return true;
    const pCols = getPipeCols(s);
    if (pCols.length === 0) return false;
    if (spec.kind === "md") {
      return pCols.length >= spec.minPipes;
    }
    // Check either column-aligned pipes within +-2 cols (handles wide/CJK glyphs) or exact pipe count
    let alignedHits = 0;
    for (const jc of spec.jCols) {
      if (pCols.some((pc) => Math.abs(pc - jc) <= 2)) alignedHits++;
    }
    const minAligned = spec.jCols.length >= 2 ? Math.min(2, spec.jCols.length) : 1;
    return alignedHits >= minAligned || pCols.length === spec.jCols.length;
  };

  for (let i = 0; i < nLines; i++) {
    if (forcedRole[i] || inFence[i] || inDiff[i]) continue;
    const spec = getTableSepSpec(linePreds[i].plain);
    if (!spec) continue;
    let start = i;
    while (start > 0 && matchesTableRunLine(start - 1, spec)) start--;
    let end = i;
    while (end + 1 < nLines && matchesTableRunLine(end + 1, spec)) end++;
    let dataRowCount = 0;
    for (let k = start; k <= end; k++) {
      const s = linePreds[k].plain;
      if (!TABLE_BORDER_LINE_RE.test(s) && !MD_TABLE_SEP_RE.test(s)) dataRowCount++;
    }
    if (dataRowCount >= 2 && end > start) {
      for (let k = start; k <= end; k++) {
        forcedRole[k] = "table";
      }
      forceBreakBefore[start] = 1;
      forceBreakAfter[end] = 1;
      i = end;
    }
  }

  // 4. Bottom-zone live HUD guard (v5+ Agent-Native IR): empty composer `>`, keybinding hints
  // (`esc to cancel`, `shift+tab`), and live status footers (`auto · Gemini ...`) stay cleanly in `hud`.
  // Outside the bottom HUD zone, a bare empty `>` stays ignored `chrome` and never bleeds into
  // subsequent CLI lifecycle/exit messages (`Resume with -c ...`).
  if (effectiveIrVersion >= 5) {
    for (let i = 0; i < nLines; i++) {
      if (forcedRole[i] || inFence[i] || inDiff[i] || isTableLine(i)) continue;
      const p = linePreds[i].plain;
      if (BARE_EMPTY_PROMPT_RE.test(p)) {
        forcedRole[i] = isInBottomHudZone(i) ? "hud" : "chrome";
        forceBreakBefore[i] = 1;
        forceBreakAfter[i] = 1;
        continue;
      }
      if (CLI_LIFECYCLE_LINE_RE.test(p)) {
        forceBreakBefore[i] = 1;
        forceBreakAfter[i] = 1;
        if (linePreds[i].role === "user_turn" || linePreds[i].role === "prompt") {
          forcedRole[i] = "prose";
        }
        continue;
      }
      if (!isInBottomHudZone(i)) continue;
      const bgInfo = getLineBgInfo(linePreds[i]);
      if (
        (HUD_HINT_LINE_RE.test(p) || HUD_STATUS_FOOTER_RE.test(p)) &&
        !(bgInfo.hasBg && bgInfo.bgKind === "neutral" && COMPOSER_PROMPT_RE.test(p))
      ) {
        forcedRole[i] = "hud";
        forceBreakBefore[i] = 1;
        forceBreakAfter[i] = 1;
      } else if (STEP_COUNTER_LINE_RE.test(p)) {
        // Live bottom step counter (e.g. `2/5 steps` or `⠋ 3/5 steps`) in the bottom HUD zone
        forcedRole[i] = "hud";
        forceBreakBefore[i] = 1;
        forceBreakAfter[i] = 1;
      }
    }
  }

  // 4b. Shell prompt isolation: distinguish shell commands (`user@host dir % agy`) from conversational
  // `user_turn` and prevent next-line process output (`[TUN]`, banners) from merging into the prompt.
  for (let i = 0; i < nLines; i++) {
    if (forcedRole[i] || inFence[i] || inDiff[i] || isTableLine(i)) continue;
    const p = linePreds[i].plain;
    if (!SHELL_PROMPT_LINE_RE.test(p)) continue;
    forcedRole[i] = "prompt";
    forceBreakBefore[i] = 1;
    forceBreakAfter[i] = 1;
    if (i + 1 < nLines && !forcedRole[i + 1] && !inFence[i + 1] && !inDiff[i + 1]) {
      const nextTrim = linePreds[i + 1].plain.trim();
      if (
        /^\[[A-Z0-9_.-]{2,20}\]$/.test(nextTrim) &&
        (linePreds[i + 1].role === "prompt" || linePreds[i + 1].role === "user_turn")
      ) {
        forcedRole[i + 1] = "log_entry";
        forceBreakBefore[i + 1] = 1;
        forceBreakAfter[i + 1] = 1;
      }
    }
  }

  // 5. Historical user-turn invariant: modern agent CLIs (agy, Claude Code, Codex) render
  // mid-scrollback user prompts (`> ...`, ` > f`, `❯ ...`) as neutral/slate ANSI background-tinted bars
  // (sometimes only on line 1, with lines 2+ as 2-space-indented prose without bg fill), whereas
  // Markdown blockquotes (`> note`) have no background fill and git diffs have chromatic red/green bg.
  const TINTED_PROMPT_START_RE = /^\s{0,2}[>❯›](?:\s|$)/;
  const userTurnRole = effectiveIrVersion >= 5 ? "user_turn" : "prompt";
  const forcedUserTurnCont = new Uint8Array(nLines);
  const isUserTurnHardStop = (plain) => {
    const t = plain.trim();
    if (!t) return true;
    return (
      TINTED_PROMPT_START_RE.test(plain) ||
      SHELL_PROMPT_LINE_RE.test(plain) ||
      isBlockArtLine(plain) ||
      CLI_LIFECYCLE_LINE_RE.test(plain) ||
      THOUGHT_LINE_START_RE.test(plain) ||
      CHECKLIST_LINE_START_RE.test(plain) ||
      TREE_LINE_START_RE.test(plain) ||
      LIST_ITEM_START_RE.test(plain) ||
      MD_HEADING_START_RE.test(plain) ||
      HUD_HINT_LINE_RE.test(plain) ||
      STEP_COUNTER_LINE_RE.test(plain) ||
      Boolean(parseDividerMeta(t)) ||
      (TOOL_VERB_HEAD_RE.test(t) && /^[●•⏺◆◇⚡▶]/.test(t))
    );
  };
  let sessionHasNeutralBgPrompt = false;
  for (let i = 0; i < nLines; i++) {
    if (inFence[i] || inDiff[i] || isTableLine(i)) continue;
    const lp = linePreds[i];
    const bgInfo = getLineBgInfo(lp);
    if (TINTED_PROMPT_START_RE.test(lp.plain) && bgInfo.hasBg && bgInfo.bgKind === "neutral") {
      sessionHasNeutralBgPrompt = true;
      break;
    }
  }
  for (let i = 0; i < nLines; i++) {
    if (forcedRole[i] || inFence[i] || inDiff[i] || isTableLine(i)) continue;
    const lp = linePreds[i];
    const bgInfo = getLineBgInfo(lp);
    const hasNeutralBgStart = TINTED_PROMPT_START_RE.test(lp.plain) && bgInfo.hasBg && bgInfo.bgKind === "neutral";
    const hasNeuralUserTurnStart =
      effectiveIrVersion >= 5 &&
      !sessionHasNeutralBgPrompt &&
      !bgInfo.hasBg &&
      TINTED_PROMPT_START_RE.test(lp.plain) &&
      !BARE_EMPTY_PROMPT_RE.test(lp.plain) &&
      lp.role === "user_turn";
    if (!hasNeutralBgStart && !hasNeuralUserTurnStart) {
      if (effectiveIrVersion >= 5 && lp.role === "user_turn" && !bgInfo.hasBg) {
        if (sessionHasNeutralBgPrompt && TINTED_PROMPT_START_RE.test(lp.plain)) {
          // Untinted `> ...` inside a session with tinted agent prompts is a Markdown blockquote, never user_turn.
          forcedRole[i] = "prose";
        } else if (
          !TINTED_PROMPT_START_RE.test(lp.plain) &&
          (CHECKLIST_LINE_START_RE.test(lp.plain) ||
            TREE_LINE_START_RE.test(lp.plain) ||
            LIST_ITEM_START_RE.test(lp.plain) ||
            isUserTurnHardStop(lp.plain))
        ) {
          // Untinted checklist/bullet/structural lines immediately following a user_turn are agent output, never user_turn.
          forcedRole[i] = "prose";
        }
      }
      continue;
    }
    if (effectiveIrVersion >= 5 && isInBottomHudZone(i) && BARE_EMPTY_PROMPT_RE.test(lp.plain)) {
      forcedRole[i] = "hud";
      forceBreakBefore[i] = 1;
      forceBreakAfter[i] = 1;
      continue;
    }
    forcedRole[i] = userTurnRole;
    forceBreakBefore[i] = 1;
    let lastK = i;
    for (let k = i + 1; k < nLines; k++) {
      if (forcedRole[k] || inFence[k] || inDiff[k] || isTableLine(k)) break;
      const kp = linePreds[k];
      const kBg = getLineBgInfo(kp);
      if (kp.plain.trim().length === 0) break;
      if (kBg.bgKind === "chromatic") break;
      if (isUserTurnHardStop(kp.plain)) break;
      const continuesBg = kBg.hasBg && kBg.bgKind === "neutral";
      const continuesIndentedProse = !kBg.hasBg && /^ {2,4}\S/.test(kp.plain);
      if (!continuesBg && !continuesIndentedProse) break;
      forcedRole[k] = userTurnRole;
      forcedUserTurnCont[k] = 1;
      lastK = k;
    }
    forceBreakAfter[lastK] = 1;
    i = lastK;
  }

  // Width-aware conservative unwrapping calibration ("never worse than raw"):
  // Compute effective wrap width floor when paneWidth >= 32 (capped at 84 cols for wide panes
  // where agent CLIs wrap prose inside an 80-col inner reading column).
  const widthGateFloor =
    paneWidth && paneWidth >= 32 ? Math.max(24, Math.floor(Math.min(paneWidth, 84) * 0.72) - 4) : 0;

  const isHardNonJoinStart = (plain) => {
    const t = plain.trim();
    if (!t) return true;
    return (
      CHECKLIST_LINE_START_RE.test(plain) ||
      TREE_LINE_START_RE.test(plain) ||
      ACTION_SUMMARY_META_RE.test(t) ||
      EXPAND_HINT_META_RE.test(t) ||
      STEP_COUNTER_LINE_RE.test(plain) ||
      HUD_HINT_LINE_RE.test(plain) ||
      COMPOSER_PROMPT_RE.test(plain) ||
      THOUGHT_LINE_START_RE.test(plain) ||
      MD_HEADING_START_RE.test(plain) ||
      Boolean(parseDividerMeta(t)) ||
      (TOOL_VERB_HEAD_RE.test(t) && /^[●•⏺◆◇⚡▶]/.test(t))
    );
  };

  const CLOSED_TOOL_CALL_RE = /^[●•⏺◆◇⚡▶]\s+[A-Za-z][A-Za-z0-9_.-]*\([^)]*\)\s*$/;
  const isSingleLineAnchor = (plain) => {
    const t = plain.trim();
    if (!t) return true;
    return (
      BARE_EMPTY_PROMPT_RE.test(plain) ||
      HUD_HINT_LINE_RE.test(plain) ||
      ACTION_SUMMARY_META_RE.test(t) ||
      EXPAND_HINT_META_RE.test(t) ||
      STEP_COUNTER_LINE_RE.test(plain) ||
      CLOSED_TOOL_CALL_RE.test(t) ||
      Boolean(parseDividerMeta(t))
    );
  };

  for (let i = 0; i < nLines; i++) {
    const lp = linePreds[i];
    const prevLp = i > 0 ? linePreds[i - 1] : null;
    let prevJoin = prevLp ? prevLp.nlOp : "KEEP_NL";
    let trimMidTokenIndent = false;

    // Never unwrap inside code fences
    if (inFence[i] || (i > 0 && inFence[i - 1])) {
      prevJoin = "KEEP_NL";
    }

    // Structural mid-decimal wrap invariant: never split a decimal wrapped across lines
    // inside an unclosed parenthesis (`Morph (0.\n  66s)`) or directly into a numeric unit (`0.\n  66s`).
    if (
      prevLp &&
      !inFence[i] &&
      !inFence[i - 1] &&
      !inDiff[i] &&
      !inDiff[i - 1] &&
      forceBreakBefore[i] !== 1 &&
      forceBreakAfter[i - 1] !== 1 &&
      forcedRole[i] === forcedRole[i - 1] &&
      prevLp.role !== "table" &&
      lp.role !== "table" &&
      prevLp.role !== "chrome" &&
      lp.role !== "chrome" &&
      prevLp.role !== "prompt" &&
      lp.role !== "prompt" &&
      prevLp.role !== "hud" &&
      lp.role !== "hud" &&
      prevLp.role !== "blank" &&
      lp.role !== "blank" &&
      lp.role !== "code_diff" &&
      !TABLE_BORDER_LINE_RE.test(prevLp.plain) &&
      !TABLE_BORDER_LINE_RE.test(lp.plain) &&
      !TABLE_BOX_ROW_RE.test(prevLp.plain) &&
      !LIST_ITEM_START_RE.test(lp.plain) &&
      !CHECKLIST_LINE_START_RE.test(lp.plain) &&
      MID_DECIMAL_TAIL_RE.test(prevLp.plain)
    ) {
      const nextTrimStart = lp.plain.trimStart();
      const streamHasOpenParen = curStream
        ? hasUnclosedParen(curStream.chars.join(""))
        : hasUnclosedParen(prevLp.plain);
      const isMidDecimalParen = streamHasOpenParen && MID_DECIMAL_CONT_PAREN_RE.test(nextTrimStart);
      const isMidDecimalUnit = MID_DECIMAL_CONT_UNIT_RE.test(nextTrimStart);
      if (isMidDecimalParen || isMidDecimalUnit) {
        prevJoin = "JOIN_EMPTY";
        trimMidTokenIndent = true;
      }
    }

    // Contiguous multi-line user_turn continuation (including when ANSI bg drops after line 1)
    if (prevLp && forcedUserTurnCont[i] === 1 && forceBreakBefore[i] !== 1) {
      prevJoin = "JOIN_SPACE";
    }

    // Never unwrap/join across table borders, forced boundaries, checklist/tree/HUD/divider anchors,
    // sibling list starts, or short non-wrapping lines when paneWidth is known.
    if (prevLp && (prevJoin === "JOIN_SPACE" || prevJoin === "JOIN_EMPTY")) {
      const hitTable =
        TABLE_BORDER_LINE_RE.test(lp.plain) ||
        TABLE_BORDER_LINE_RE.test(prevLp.plain) ||
        TABLE_BOX_ROW_RE.test(prevLp.plain) ||
        prevLp.role === "table" ||
        lp.role === "table" ||
        forcedRole[i] === "table" ||
        forcedRole[i - 1] === "table";
      const hitForcedBoundary =
        forceBreakBefore[i] === 1 ||
        forceBreakAfter[i - 1] === 1 ||
        forcedRole[i] !== forcedRole[i - 1];
      const hitRoleBoundary =
        (prevLp.role === "hud" || lp.role === "hud") &&
        forcedRole[i] !== "hud" &&
        forcedUserTurnCont[i] !== 1;
      const hitSiblingListOrWidget =
        !inFence[i] &&
        !inFence[i - 1] &&
        !inDiff[i] &&
        !inDiff[i - 1] &&
        prevLp.role !== "code_diff" &&
        lp.role !== "code_diff" &&
        prevLp.role !== "table" &&
        lp.role !== "table" &&
        ((LIST_ITEM_START_RE.test(lp.plain) && !/^(?:---|\+\+\+|@@)/.test(lp.plain.trim())) ||
          isHardNonJoinStart(lp.plain) ||
          isSingleLineAnchor(prevLp.plain));

      // PTY hard-wrap invariant: when paneWidth is known and a prose line stops 4+ columns
      // short of the right margin ending on a normal letter (followed by a lowercase word),
      // the PTY could not have mid-word hard-split there — it was a word-wrap space.
      if (
        prevJoin === "JOIN_EMPTY" &&
        !trimMidTokenIndent &&
        paneWidth &&
        paneWidth >= 40 &&
        !inFence[i] &&
        !inDiff[i] &&
        prevLp.role === "prose" &&
        lp.role === "prose"
      ) {
        const prevRight = prevLp.plain.trimEnd();
        const prevCols = Array.from(prevRight).length;
        const nextLeft = lp.plain.trimStart();
        if (prevCols <= paneWidth - 4 && /[A-Za-z]$/.test(prevRight) && /^[a-z]/.test(nextLeft)) {
          prevJoin = "JOIN_SPACE";
        }
      }

      let hitWidthGate = false;
      if (
        (prevJoin === "JOIN_SPACE" || (prevJoin === "JOIN_EMPTY" && !trimMidTokenIndent)) &&
        forcedUserTurnCont[i] !== 1 &&
        widthGateFloor > 0 &&
        !inFence[i] &&
        !inDiff[i] &&
        prevLp.role !== "table" &&
        lp.role !== "table" &&
        prevLp.role !== "code_diff" &&
        lp.role !== "code_diff"
      ) {
        const prevTrimRight = prevLp.plain.trimEnd();
        const prevLen = Array.from(prevTrimRight).length;
        const nextTrim = lp.plain.trimStart();
        const nextIndent = lp.plain.length - nextTrim.length;
        const nextWordLen = Array.from((nextTrim.match(/^\S+/) || [""])[0]).length;
        const combinedLen = prevJoin === "JOIN_SPACE" ? prevLen + 1 + nextWordLen : prevLen + nextWordLen;
        if (combinedLen < widthGateFloor) {
          const isMidClauseHangingWrap =
            prevJoin === "JOIN_SPACE" &&
            nextIndent >= 2 &&
            /^[a-z]/.test(nextTrim) &&
            !/[.!?:;]$/.test(prevTrimRight) &&
            prevLen >= 12;
          const isWidePane80ColProseWrap =
            prevJoin === "JOIN_SPACE" &&
            paneWidth > 88 &&
            prevLp.role === "prose" &&
            lp.role === "prose" &&
            prevLen >= 60 &&
            combinedLen >= 72 &&
            !/[.!?:;]$/.test(prevTrimRight) &&
            /^[a-z]/.test(nextTrim);
          if (!isMidClauseHangingWrap && !isWidePane80ColProseWrap) {
            hitWidthGate = true;
          }
        }
      }

      if (hitTable || hitForcedBoundary || hitRoleBoundary || hitSiblingListOrWidget || hitWidthGate) {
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
        bgFlags: [],
        bgKinds: [],
        dimGrayFlags: [],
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
      // Collapse trailing right-padding spaces (e.g. full-width bg-tinted prompt bars) to a single join space.
      const prevBg = curStream.bgFlags.length > 0 ? curStream.bgFlags[curStream.bgFlags.length - 1] : 0;
      const prevBk = curStream.bgKinds.length > 0 ? curStream.bgKinds[curStream.bgKinds.length - 1] : 0;
      const prevDg = curStream.dimGrayFlags.length > 0 ? curStream.dimGrayFlags[curStream.dimGrayFlags.length - 1] : 0;
      while (curStream.chars.length > 0 && curStream.chars[curStream.chars.length - 1] === " ") {
        curStream.chars.pop();
        curStream.acts.pop();
        curStream.bios.pop();
        curStream.styleCodes.pop();
        curStream.bgFlags.pop();
        curStream.bgKinds.pop();
        curStream.dimGrayFlags.pop();
        curStream.roleVecs.pop();
        curStream.cols.pop();
        curStream.coals.pop();
        curStream.charLineIdx.pop();
      }
      if (curStream.chars.length > 0) {
        const prevSc = curStream.styleCodes.length > 0 ? curStream.styleCodes[curStream.styleCodes.length - 1] : 0;
        let nextFirstIdx = 0;
        while (nextFirstIdx < lp.plainChars.length && lp.plainChars[nextFirstIdx] === " ") nextFirstIdx++;
        const nextSc =
          lp.charStyleCodes && nextFirstIdx < lp.charStyleCodes.length ? lp.charStyleCodes[nextFirstIdx] || 0 : 0;
        curStream.chars.push(" ");
        curStream.acts.push(ACT_KEEP);
        curStream.bios.push(0);
        curStream.styleCodes.push(prevSc === nextSc ? prevSc : 0);
        curStream.bgFlags.push(prevBg);
        curStream.bgKinds.push(prevBk);
        curStream.dimGrayFlags.push(prevDg);
        curStream.roleVecs.push(null);
        curStream.cols.push(lp.collapseScore);
        curStream.coals.push(lp.coalesceScore);
        curStream.charLineIdx.push(lp.lineIdx);
      }
    }

    const startTrim =
      isCont && (prevJoin === "JOIN_SPACE" || trimMidTokenIndent)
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
          : lineForced === "prompt" ||
              lineForced === "user_turn" ||
              lineForced === "hud" ||
              lineForced === "banner" ||
              lineForced === "code_diff"
            ? ACT_KEEP
            : lp.charAct[c];
      curStream.acts.push(act);
      curStream.bios.push(lp.charBio[c]);
      curStream.styleCodes.push(lp.charStyleCodes && c < lp.charStyleCodes.length ? lp.charStyleCodes[c] || 0 : 0);
      curStream.bgFlags.push(lp.charBgFlags && c < lp.charBgFlags.length ? lp.charBgFlags[c] || 0 : 0);
      curStream.bgKinds.push(lp.charBgKinds && c < lp.charBgKinds.length ? lp.charBgKinds[c] || 0 : 0);
      curStream.dimGrayFlags.push(
        lp.charDimGrayFlags && c < lp.charDimGrayFlags.length ? lp.charDimGrayFlags[c] || 0 : 0
      );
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
    const streamText = st.chars.join("");
    const isSpaceAlignedTableRow =
      st.sourceLines.length === 1 &&
      !/[█▏▎▍▌▋▊▉]|%\||it\/s\]|\[[=>-]{3,}/.test(streamText) &&
      /^\s*\S+(?:\s{2,}\S+){2,}\s*$/.test(streamText);
    const segments = [];
    let segStart = 0;
    let hasKeptInSeg = false;

    for (let c = 0; c < st.chars.length; c++) {
      const a = st.acts[c];
      const ignoreTableColSplit =
        isSpaceAlignedTableRow &&
        st.chars[c] === " " &&
        c + 1 < st.chars.length &&
        st.chars[c + 1] === " ";
      if (a === ACT_SPLIT_BEFORE && hasKeptInSeg && !ignoreTableColSplit) {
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
          const rLim = Math.min(numRoles, rv.length);
          for (let r = 0; r < rLim; r++) roleSum[r] += rv[r];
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
      let role = st.forcedRole || roleNames[roleId];
      let collapse = colSum / Math.max(1, cnt) > 0.0;
      const coalesce = coalSum / Math.max(1, cnt) > 0.0;

      const segChars = keptIdx.map((c) => st.chars[c]);
      const segActs = keptIdx.map((c) => st.acts[c]);
      const segBios = keptIdx.map((c) => st.bios[c]);
      const segStyleCodes = keptIdx.map((c) => st.styleCodes[c] || 0);
      const segBgFlags = keptIdx.map((c) => st.bgFlags[c] || 0);
      const segBgKinds = keptIdx.map((c) => st.bgKinds[c] || 0);
      const segDimGray = keptIdx.map((c) => st.dimGrayFlags[c] || 0);
      const segRaw = segChars.join("");
      const segLinesPre = segLineSet.size > 0 ? Array.from(segLineSet).sort((a, b) => a - b) : [...st.sourceLines];
      // Mid-transcript HUD gate: never allow `hud` outside the bottom HUD zone unless explicitly
      // enclosed in paired composer rails.
      if (
        effectiveIrVersion >= 5 &&
        role === "hud" &&
        !st.forcedRole &&
        segLinesPre.length > 0 &&
        segLinesPre.every((li) => !isInBottomHudZone(li))
      ) {
        if (BARE_EMPTY_PROMPT_RE.test(segRaw)) {
          role = "chrome";
        } else if (COMPOSER_PROMPT_RE.test(segRaw)) {
          role = "user_turn";
        } else {
          role = "prose";
        }
      }
      if (effectiveIrVersion < 5) {
        if (role === "user_turn") {
          role = "prompt";
        } else if (role === "hud") {
          role = COMPOSER_PROMPT_RE.test(segRaw) ? "prompt" : "chrome";
        } else if (role === "banner") {
          role = "code_diff";
        }
      }

      let tsBuf = null;
      let srcBuf = null;
      let bodyStart = 0;
      const prefixRe =
        /^(\^C\s*)?(\[\s*(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?|[\d:.]+s?)\s*\])?\s*(\[[A-Za-z0-9_.:-]+\]|@[a-z][a-z0-9_-]*:)?\s*/;
      const hasLift = segActs.some((a) => a === ACT_LIFT_TS || a === ACT_LIFT_SRC);
      const hasIsoTs = /^\[\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(segRaw);
      if ((hasLift || hasIsoTs) && role !== "chrome" && role !== "blank" && role !== "hud" && role !== "user_turn") {
        const pm = prefixRe.exec(segRaw);
        if (pm && (pm[2] || pm[3])) {
          if (pm[2]) tsBuf = pm[2].trim();
          if (pm[3]) srcBuf = pm[3].trim().replace(/^\[|\]$|:$/g, "");
          bodyStart = Array.from(segRaw.slice(0, pm[0].length)).length;
        }
      }

      const BOX_GLYPH_RE = /[╭╮╰╯│─┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬┃━]/;
      const TABLE_GRID_RE = /[┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬]/;
      const isLabeledDivider = Boolean(parseDividerMeta(segRaw));
      const preserveTableGrid =
        st.forcedRole !== "chrome" && (role === "table" || TABLE_GRID_RE.test(segRaw) || isLabeledDivider);
      const hasAlnum = /[A-Za-z0-9]/.test(segRaw);

      const bodyChars = [];
      const bodyBios = [];
      const bodyStyleCodes = [];
      const bodyBgFlags = [];
      const bodyBgKinds = [];
      const bodyDimGray = [];
      for (let k = bodyStart; k < segChars.length; k++) {
        if (segActs[k] === ACT_STRIP_CHROME && !preserveTableGrid) {
          if (BOX_GLYPH_RE.test(segChars[k]) || !hasAlnum) {
            continue;
          }
        }
        bodyChars.push(segChars[k]);
        bodyBios.push(segBios[k]);
        bodyStyleCodes.push(segStyleCodes[k]);
        bodyBgFlags.push(segBgFlags[k]);
        bodyBgKinds.push(segBgKinds[k]);
        bodyDimGray.push(segDimGray[k]);
      }

      let cleanText = bodyChars.join("");
      let cleanBios = bodyBios;
      let cleanStyleCodes = bodyStyleCodes;
      let cleanBgFlags = bodyBgFlags;
      let cleanBgKinds = bodyBgKinds;
      let cleanDimGray = bodyDimGray;
      if (role !== "chrome" && role !== "blank" && cleanText.trim().length === 0 && segRaw.trim().length > 0) {
        cleanText = segRaw;
        cleanBios = segBios;
        cleanStyleCodes = segStyleCodes;
        cleanBgFlags = segBgFlags;
        cleanBgKinds = segBgKinds;
        cleanDimGray = segDimGray;
      }

      // Keep compiler diagnostic gutter caret/pointer lines (e.g. rustc `   |   ^^^^^ ...`)
      // as aligned code_diff so leading indentation is preserved and they stay attached to the snippet.
      const COMPILER_GUTTER_CARET_RE = /^\s*(?:\d+\s*)?[|│]\s+.*(?:\^{2,}|~{2,}|-{3,})/;
      if (role === "error" && COMPILER_GUTTER_CARET_RE.test(cleanText)) {
        role = "code_diff";
      }

      // Preserve collapsed reasoning headers (`○ Thought for 22.9s (...)`) when narrow-pane wrapping
      // causes prose-like continuation lines to outvote the opening `thought` line in char-averaged logits.
      const streamInCodeOrDiff = st.sourceLines.some((li) => inFence[li] || inDiff[li]);
      if (
        !st.forcedRole &&
        !streamInCodeOrDiff &&
        role !== "code_diff" &&
        role !== "table" &&
        role !== "chrome" &&
        role !== "hud" &&
        role !== "user_turn" &&
        THOUGHT_LINE_START_RE.test(cleanText)
      ) {
        role = "thought";
        collapse = true;
      }

      const preserveLeadingSpaces = role === "code_diff" || role === "banner" || role === "table";
      const trimmed = preserveLeadingSpaces ? cleanText.trimEnd() : cleanText.trim();
      if (role === "chrome" && !hasAlnum && !preserveTableGrid) continue;
      if (!trimmed.trim() && (role === "chrome" || role === "blank")) continue;

      const rawLeadSpaces = Array.from(
        cleanText.slice(0, cleanText.length - cleanText.trimStart().length)
      ).length;
      const leadTrim = preserveLeadingSpaces ? 0 : rawLeadSpaces;
      const segLeadSpaces = Array.from(
        segRaw.slice(0, segRaw.length - segRaw.trimStart().length)
      ).length;
      const blockIndent = bodyStart === 0 ? rawLeadSpaces : segLeadSpaces;
      const trimmedChars = Array.from(trimmed);
      const trimmedBios = cleanBios.slice(leadTrim, leadTrim + trimmedChars.length);
      const trimmedStyleCodes = cleanStyleCodes.slice(leadTrim, leadTrim + trimmedChars.length);
      const trimmedBgFlags = cleanBgFlags.slice(leadTrim, leadTrim + trimmedChars.length);
      const trimmedBgKinds = cleanBgKinds.slice(leadTrim, leadTrim + trimmedChars.length);
      const trimmedDimGray = cleanDimGray.slice(leadTrim, leadTrim + trimmedChars.length);

      // Compute lossless visual metadata (`hasBg`, `bgKind`, `isDim`) over non-whitespace chars
      let visNonSpace = 0;
      let visBg = 0;
      let visBgNeutral = 0;
      let visBgChromatic = 0;
      let visDim = 0;
      for (let k = 0; k < trimmedChars.length; k++) {
        if (trimmedChars[k] === " " || trimmedChars[k] === "\t") continue;
        visNonSpace++;
        if (trimmedBgFlags[k]) {
          visBg++;
          if (trimmedBgKinds[k] === -1) visBgChromatic++;
          else visBgNeutral++;
        }
        if (trimmedDimGray[k] || (trimmedStyleCodes[k] & 16)) {
          visDim++;
        }
      }
      const blockHasBg = visNonSpace > 0 && visBg * 2 >= visNonSpace;
      const blockBgKind = !blockHasBg
        ? "none"
        : visBgChromatic > visBgNeutral
          ? "chromatic"
          : "neutral";
      const blockIsDim = visNonSpace > 0 && visDim * 2 >= visNonSpace;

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
      rawBlocks.push({
        role,
        indent: blockIndent,
        hasBg: blockHasBg,
        bgKind: blockBgKind,
        isDim: blockIsDim,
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
  enrichStructuredSubtypes(structuredBlocks, effectiveIrVersion);
  const displayBlocks = coalesceBlocks(structuredBlocks);
  const transcriptBlocks = displayBlocks.filter((b) => b.role !== "hud");
  const hudBlocks = displayBlocks.filter((b) => b.role === "hud");
  const hud = parseHudSummary(hudBlocks);
  return {
    irVersion: effectiveIrVersion,
    linePreds,
    rawBlocks: structuredBlocks,
    blocks: displayBlocks,
    transcriptBlocks,
    hudBlocks,
    hud,
  };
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
  const numRoles =
    outputs.role_logits && Array.isArray(outputs.role_logits.dims) && outputs.role_logits.dims.length >= 3
      ? outputs.role_logits.dims[2]
      : ROLES.length;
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
  let numRoles = ROLES.length;
  for (let wi = 0; wi < windowSlicesList.length; wi++) {
    for (const sl of windowSlicesList[wi].values()) {
      if (sl && sl.roleSum && sl.roleSum.length > numRoles) {
        numRoles = sl.roleSum.length;
        break;
      }
    }
    if (numRoles > ROLES.length) break;
  }
  const roleNames = numRoles > ROLES.length ? ROLES_V5 : ROLES;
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
        charBgFlags: pkt.charBgFlags || null,
        charBgKinds: pkt.charBgKinds || null,
        charDimGrayFlags: pkt.charDimGrayFlags || null,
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
    const rLim = Math.min(numRoles, sl.roleSum.length);
    for (let r = 0; r < rLim; r++) acc.lineRoleSum[r] += sl.roleSum[r];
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
      charBgFlags: acc.charBgFlags,
      charBgKinds: acc.charBgKinds,
      charDimGrayFlags: acc.charDimGrayFlags,
      crOverwrites: acc.crOverwrites,
      nlOpId: acc.nlOpId,
      nlOp: NL_OPS[acc.nlOpId],
      roleId,
      role: roleNames[roleId],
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
    let auxDim = 12;
    const metaList = Array.isArray(session?.inputMetadata)
      ? session.inputMetadata
      : session?.inputMetadata && typeof session.inputMetadata === "object"
        ? Object.values(session.inputMetadata)
        : [];
    const auxMeta = metaList.find((m) => m && m.name === "aux_feats");
    const lastDim = auxMeta && Array.isArray(auxMeta.shape) ? auxMeta.shape[auxMeta.shape.length - 1] : null;
    if (typeof lastDim === "number" && lastDim >= 12) {
      auxDim = lastDim;
    }
    this.auxDim = auxDim;

    let numRoles = ROLES.length;
    const outMetaList = Array.isArray(session?.outputMetadata)
      ? session.outputMetadata
      : session?.outputMetadata && typeof session.outputMetadata === "object"
        ? Object.values(session.outputMetadata)
        : [];
    const roleMeta = outMetaList.find((m) => m && m.name === "role_logits");
    const roleLastDim = roleMeta && Array.isArray(roleMeta.shape) ? roleMeta.shape[roleMeta.shape.length - 1] : null;
    if (typeof roleLastDim === "number" && roleLastDim >= ROLES.length) {
      numRoles = roleLastDim;
    }
    this.numRoles = numRoles;
    this.irVersion = numRoles >= ROLES_V6.length ? 6 : numRoles >= ROLES_V5.length ? 5 : 4;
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
    const D = this.auxDim;
    const tokenIdsBig = new BigInt64Array(T);
    const auxFlat = new Float32Array(T * D);
    const attnMask = new Float32Array(T);
    for (let i = 0; i < T; i++) {
      tokenIdsBig[i] = BigInt(tokenIds[i]);
      const f = auxFeats[i];
      const off = i * D;
      const flen = Math.min(D, f.length);
      for (let j = 0; j < flen; j++) auxFlat[off + j] = f[j];
      attnMask[i] = 1.0;
    }

    const feeds = {
      token_ids: new this.ort.Tensor("int64", tokenIdsBig, [1, T]),
      aux_feats: new this.ort.Tensor("float32", auxFlat, [1, T, D]),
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
      irVersion = "auto",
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
          auxDim: this.auxDim,
        });
        for (const p of lp) packets.push(p);
      }
      if (this.auxDim >= 20) populateV6ContextFeats(packets, { dropAnsi });
    } else {
      const allLines = rawText.replace(/\r\n/g, "\n").split("\n");
      packets = encodeAllLines(this.tokenizer, allLines, {
        paneWidth,
        dropAnsi,
        dropWidth,
        maxLineTokens: Math.min(windowTokens - 4, 480),
        carryAnsi,
        auxDim: this.auxDim,
      });
    }

    const { windows, totalTokens } = buildPacketWindows(packets, {
      windowTokens,
      strideTokens,
      singlePassLimit,
    });
    if (totalTokens === 0) {
      const resolvedIr = irVersion === "auto" ? this.irVersion : irVersion;
      return {
        irVersion: resolvedIr,
        rawSource: rawText,
        linePreds: [],
        rawBlocks: [],
        blocks: [],
        transcriptBlocks: [],
        hudBlocks: [],
        hud: null,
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
    const resolvedIr = irVersion === "auto" ? this.irVersion : irVersion;
    const decoded = decodeLinePredictionsV2(linePreds, { spanMode, paneWidth, irVersion: resolvedIr });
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
        ((Math.round(f[7] || 0) & 1) << 1) |
        ((Math.round(f[8] || 0) & 1) << 2) |
        ((Math.round(f[9] || 0) & 1) << 3) |
        (((Math.round(f[10] || 0) + 1) & 3) << 4) |
        (((Math.round(f[11] || 0) + 1) & 3) << 6) |
        ((Math.round(f[12] || 0) & 1) << 8) |
        ((Math.round(f[13] || 0) & 1) << 9) |
        (((Math.round((f[14] || 0) * 2) + 2) & 7) << 10) |
        (((Math.round(f[15] || 0) + 1) & 3) << 13);
      h ^= (Math.round(f[0] * 100) << 16) ^ (Math.round(f[2] * 1000) << 15) ^ styleBits;
      if (f.length >= 20) {
        const v6Bits =
          (Math.round((f[16] || 0) * 16) & 31) |
          ((Math.round((f[17] || 0) * 16) & 31) << 5) |
          (((Math.round(f[18] || 0) + 1) & 3) << 10) |
          ((Math.round(f[19] || 0) & 1) << 12);
        h ^= v6Bits << 3;
      }
      h = Math.imul(h, 16777619) >>> 0;
    }
  }
  if (p.charBgFlags && p.charBgFlags.length > 0) {
    let bgCnt = 0;
    let bkSum = 0;
    for (let k = 0; k < p.charBgFlags.length; k++) {
      if (p.charBgFlags[k]) bgCnt++;
      if (p.charBgKinds && k < p.charBgKinds.length) bkSum += p.charBgKinds[k];
    }
    h ^= (bgCnt << 8) ^ (bkSum & 255);
    h = Math.imul(h, 16777619) >>> 0;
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
      irVersion: "auto",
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
        auxDim: this.engine.auxDim,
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
        auxDim: this.engine.auxDim,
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
    if (this.engine.auxDim >= 20) {
      populateV6ContextFeats(packets, { dropAnsi: this.options.dropAnsi });
    }

    const { windows, totalTokens } = buildPacketWindows(packets, {
      windowTokens: this.options.windowTokens,
      strideTokens: this.options.strideTokens,
      singlePassLimit: this.options.singlePassLimit,
    });

    if (totalTokens === 0) {
      const resolvedIr = this.options.irVersion === "auto" ? this.engine.irVersion : this.options.irVersion;
      const empty = {
        irVersion: resolvedIr,
        revision: myRev,
        rawSource,
        linePreds: [],
        rawBlocks: [],
        blocks: [],
        transcriptBlocks: [],
        hudBlocks: [],
        hud: null,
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
    const resolvedIr = this.options.irVersion === "auto" ? this.engine.irVersion : this.options.irVersion;
    const decoded = decodeLinePredictionsV2(linePreds, {
      spanMode: this.options.spanMode,
      paneWidth: this.options.paneWidth,
      irVersion: resolvedIr,
    });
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
