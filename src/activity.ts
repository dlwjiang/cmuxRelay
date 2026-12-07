import crypto from 'node:crypto';
import { stripAnsi } from './brief.ts';
import type { AgentActivityState, SidebarMetadata, SurfaceRole, SurfaceSummary } from './types.ts';

const HORIZONTAL_RULE_RE = /^[─━═\-_]{8,}$/;
const AGENT_MODEL_FOOTER_RE = /^[●◆◉○◈◇]\s+\S+.*\/model\b/i;
const AGENT_QUOTA_BAR_RE = /[◐◑◒◓◔◕]\s*\d+%/;
const AGENT_CONTEXT_BAR_RE = /^[a-zA-Z0-9._/-]+\s*[·•]\s*[━─\-]{3,}\s*\d+%/;
const SHORTCUTS_HINT_RE = /^(?:\?\s*for shortcuts\b|shift\+tab to cycle\b|alt\+m to cycle\b)/i;

/**
 * Match volatile agent CLI status-bar / decorative footer lines (dividers,
 * model/context/quota bars, shortcut hints) that can redraw or tick while an
 * agent is completely idle.
 */
export function isVolatileFooterLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  return (
    HORIZONTAL_RULE_RE.test(trimmed) ||
    AGENT_MODEL_FOOTER_RE.test(trimmed) ||
    AGENT_QUOTA_BAR_RE.test(trimmed) ||
    AGENT_CONTEXT_BAR_RE.test(trimmed) ||
    SHORTCUTS_HINT_RE.test(trimmed)
  );
}

/**
 * Extract a canonical fixed tail from terminal text so activity change-detection
 * compares identical trailing windows regardless of whether the sample came from
 * a 35-line probe or a 200-line full screen capture, ignoring volatile idle footer
 * redraws (quota countdowns, dividers, shortcut hints).
 */
export function canonicalActivityTail(rawText: string, maxLines = 24): string {
  const clean = stripAnsi(rawText || '').replace(/\r/g, '');
  const lines = clean.split('\n');
  const nonEmpty: string[] = [];
  for (let i = lines.length - 1; i >= 0 && nonEmpty.length < maxLines; i--) {
    const trimmed = lines[i].trimEnd();
    if (trimmed.trim().length > 0 && !isVolatileFooterLine(trimmed)) {
      nonEmpty.push(trimmed);
    }
  }
  nonEmpty.reverse();
  return nonEmpty.join('\n');
}

export function hashActivityTail(rawText: string, maxLines = 24): string {
  const canonical = canonicalActivityTail(rawText, maxLines);
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 16);
}

const PATH_ONLY_TITLE_RE = /^(?:~|\.{1,3})?\/[^\s]*$/;

const AGENT_BIN_PATH_RE =
  /\/bin\/(?:agy|antigravity|claude|codex|gemini|aider|opencode|goose|amp|cline|cursor-agent|copilot|kiro|droid|qwen|windsurf|pi)\b/i;

const AGENT_TITLE_RE =
  /(?:^|[\s/:_-])(agy|antigravity|claude|codex|gemini|aider|opencode|goose|amp|cline|cursor-agent|copilot|kiro|droid|qwen|windsurf|pi)(?:\b|$)/i;

const SERVER_TITLE_RE =
  /\b(npm|pnpm|yarn|bun|vite|next|nuxt|uvicorn|gunicorn|fastapi|rails|django|flask|docker|docker-compose|postgres|redis|supabase|cargo\s+run|go\s+run|http\.server|storybook|turbo|webpack|esbuild|tsc\s+-w|nodemon|tsx\s+watch|dev|serve|watch|server|worker|tailscale)\b/i;

const SHELL_CMD_HEAD_RE =
  /^(?:zsh|bash|sh|fish|csh|tcsh|ssh|scp|sftp|rsync|git|gh|vim|nvim|vi|nano|emacs|less|more|man|top|htop|btop|tail|head|grep|rg|ag|find|fd|ls|ll|cd|cat|bat|curl|wget|python|python3|node|ruby|perl|go|cargo|rustc|make|cmake|brew|apt|yum|pacman|kubectl|helm|terraform|aws|gcloud|az|psql|sqlite3|mysql|mongosh|redis-cli|tmux|screen|sudo|env|export|watch|docker|podman|ffmpeg|magick)\b/i;

const USER_HOST_TITLE_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::|\s|$)/;

const AGENT_SCREEN_PATTERNS: RegExp[] = [
  // Antigravity / agy / Claude / Codex / Gemini model + effort/auto/model footer
  /[●◆◉○◈◇]\s+[A-Za-z0-9._-]+\s+(?:[▪▫■□▮▯]{2,}|\S+.*\/model\b)/i,
  // Context progress bar + quota indicator (e.g. `──────── 15% · ● 88%` or `main · ━─── 8%`)
  /[━─\-]{4,}\s*\d+%\s*[·•]\s*[●◐◑◒◓◔◕]\s*\d+%/,
  /^[a-zA-Z0-9._/-]+\s*[·•]\s*[━─\-]{3,}\s*\d+%/,
  /[◐◑◒◓◔◕]\s*\d+%(?:\s*[·•]\s*\d+[dhms])/,
  // Agent CLI keyboard hints & chrome
  /(?:^|\s)(?:\?\s*for shortcuts\b|shift\+tab to cycle\b|alt\+m to cycle\b|ctrl\+[or] to expand\b|esc(?:ape)? to (?:interrupt|cancel)\b)/i,
  // Agent reasoning & structured tool rows
  /^[○●▸▾]\s*Thought for\s+\d/i,
  /^[•●⏺◆⚡]\s*(?:Ran|Running|Explored|Edited|Wrote|Read|Searched)\b(?:\s+\d+\s+[a-zA-Z]+|\s*\()/i,
  // Explicit agent CLI headers
  /\b(?:Antigravity|Claude Code|OpenAI Codex|Gemini CLI)\b/i,
];

export function detectAgentScreen(rawText: string): boolean {
  const clean = stripAnsi(rawText || '').replace(/\r/g, '');
  if (!clean.trim()) return false;
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return false;
  const windowLines = lines.slice(-40);
  return windowLines.some((line) => AGENT_SCREEN_PATTERNS.some((re) => re.test(line)));
}

function isConversationalAgentTitle(title: string): boolean {
  if (USER_HOST_TITLE_RE.test(title)) return false;
  const stripped = title.replace(/^[\u2800-\u28ff•·◦▸▶⟳⏳✦✧✻✽✶✳*○●◆◇]\s+/, '').trim();
  if (!stripped || PATH_ONLY_TITLE_RE.test(stripped)) return false;
  const words = stripped.split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  if (SHELL_CMD_HEAD_RE.test(stripped)) return false;
  // Exclude obvious CLI invocations with flags like `mytool --flag`
  if (words.some((w) => /^--[a-z0-9-]+$/i.test(w))) return false;
  // Require at least 2 plain alphabetic words (natural language topic / prompt)
  const alphaWords = words.filter((w) => /^[A-Za-z][A-Za-z0-9'’-]*[.,?!…:;]?$/.test(w));
  return alphaWords.length >= 2;
}

const SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]/;

const INTERRUPT_HINT_RE =
  /\b(?:esc(?:ape)? to (?:interrupt|cancel|stop)|ctrl[+-]c to (?:cancel|interrupt|stop)|interrupting)\b/i;

const PROGRESS_LINE_RE =
  /^(?:[•·◦▸▶⟳⏳✦✧✻✽✶✳*]\s*)?(?:thinking|working|generating|streaming|running|calling|reading|searching|editing|analyzing|planning|compiling|building|installing|evaluating|executing|writing|fetching|loading|reasoning|waiting for model)\b.*(?:\.{3}|…|\(\s*\d+(?:\.\d+)?s\b|\b\d+m\s*\d+s\b)/i;

// Antigravity background task tray row, e.g.:
// `• [19:30:42] .venv/bin/lab run EXP-104-termprism-v6-consensus-and-a... running`
const BACKGROUND_TASK_RUNNING_RE = /^[•●◦▸▶]\s*\[\d{2}:\d{2}:\d{2}\]\s+.+\brunning\s*$/i;

const COMPLETED_TIMER_RE = /\b(?:done|finished|completed|took|passed|failed|ran in|elapsed)\b/i;

const ELAPSED_TIMER_RE = /(?:\(\s*\d+s\b|[·•]\s*\d+(?:\.\d+)?s\b|\b\d+m\s*\d+s\b)/i;

const NEEDS_INPUT_RE =
  /(allow once|allow for this session|allow always|do you want to (?:proceed|run|continue|apply|overwrite)|press enter to (?:continue|confirm|select)|\[y\/n\]|\(y\/n\)|choose an option|select an option|waiting for (?:approval|confirmation|input)|enter to select)/i;

const IDLE_PROMPT_RE = /^(?:[$%#❯›>]|.+[$%#❯›>])\s*$/;

export function classifySurfaceRole(
  surface: Pick<SurfaceSummary, 'ref' | 'title' | 'type'>,
  sidebar?: SidebarMetadata,
  options?: { isAgentScreen?: boolean }
): SurfaceRole {
  if (surface.type === 'agent-session') return 'agent';
  if (sidebar?.agents?.some((a) => a.surfaceRef && a.surfaceRef === surface.ref)) {
    return 'agent';
  }
  if (options?.isAgentScreen) {
    return 'agent';
  }
  const title = (surface.title || '').trim();
  if (!title) return 'shell';

  if (PATH_ONLY_TITLE_RE.test(title)) {
    return AGENT_BIN_PATH_RE.test(title) ? 'agent' : 'shell';
  }
  if (AGENT_TITLE_RE.test(title)) {
    return 'agent';
  }
  if (SERVER_TITLE_RE.test(title)) {
    return 'server';
  }
  if (isConversationalAgentTitle(title)) {
    return 'agent';
  }
  return 'shell';
}

export function detectTerminalActivity(
  rawText: string,
  options: {
    recentlyChanged?: boolean;
  } = {}
): AgentActivityState {
  const clean = stripAnsi(rawText || '').replace(/\r/g, '');
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return options.recentlyChanged ? 'working' : 'idle';
  }

  const contentLines = lines.filter((line) => !isVolatileFooterLine(line));
  const rawTail6 = lines.slice(-6);
  const contentTail6 = contentLines.slice(-6);
  const activeTail = contentTail6.length > 0 ? [...new Set([...contentTail6, ...rawTail6])] : rawTail6;
  const lastContentLine = contentLines[contentLines.length - 1] ?? lines[lines.length - 1] ?? '';

  // Active spinner or explicit working status bar takes top priority
  // Scanning contentTail6 ensures wrapped thinking/tool lines above a multi-line CLI footer
  // (dividers + prompt + model/quota status bars) are never pushed out of the detection window.
  if (activeTail.some((line) => SPINNER_RE.test(line))) {
    return 'working';
  }
  if (
    activeTail.some(
      (line) =>
        INTERRUPT_HINT_RE.test(line) ||
        PROGRESS_LINE_RE.test(line) ||
        BACKGROUND_TASK_RUNNING_RE.test(line)
    )
  ) {
    return 'working';
  }
  if (
    activeTail.some(
      (line) =>
        ELAPSED_TIMER_RE.test(line) &&
        !COMPLETED_TIMER_RE.test(line) &&
        !IDLE_PROMPT_RE.test(line) &&
        !line.endsWith('.')
    )
  ) {
    return 'working';
  }

  // Explicit interactive confirmation / selection prompt near bottom.
  // If sitting at an empty bare prompt (`>`, `❯`, `$`), only check the 2 lines immediately
  // preceding it so old already-answered approval prompts in scrollback don't flap needs_input.
  const isAtBarePrompt = IDLE_PROMPT_RE.test(lastContentLine);
  const needsInputWindow = isAtBarePrompt ? contentLines.slice(-3, -1) : contentLines.slice(-12);
  if (needsInputWindow.some((line) => NEEDS_INPUT_RE.test(line))) {
    return 'needs_input';
  }

  // Recent output change on an active surface indicates live streaming/progress
  if (options.recentlyChanged) {
    return 'working';
  }

  if (isAtBarePrompt) {
    return 'idle';
  }

  return 'idle';
}
