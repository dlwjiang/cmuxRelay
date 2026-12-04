import crypto from 'node:crypto';
import { stripAnsi } from './brief.ts';
import type { AgentActivityState, SidebarMetadata, SurfaceRole, SurfaceSummary } from './types.ts';

/**
 * Extract a canonical fixed tail from terminal text so activity change-detection
 * compares identical trailing windows regardless of whether the sample came from
 * a 35-line probe or a 200-line full screen capture.
 */
export function canonicalActivityTail(rawText: string, maxLines = 24): string {
  const clean = stripAnsi(rawText || '').replace(/\r/g, '');
  const lines = clean.split('\n');
  const nonEmpty: string[] = [];
  for (let i = lines.length - 1; i >= 0 && nonEmpty.length < maxLines; i--) {
    const trimmed = lines[i].trimEnd();
    if (trimmed.trim().length > 0) {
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

const SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]/;

const INTERRUPT_HINT_RE =
  /\b(?:esc(?:ape)? to (?:interrupt|cancel|stop)|ctrl[+-]c to (?:cancel|interrupt|stop)|interrupting)\b/i;

const PROGRESS_LINE_RE =
  /^(?:[•·◦▸▶⟳⏳✦✧✻✽✶✳*]\s*)?(?:thinking|working|generating|streaming|running|calling|reading|searching|editing|analyzing|planning|compiling|building|installing|evaluating|executing|writing|fetching|loading|reasoning|waiting for model)\b.*(?:\.{3}|…|\(\s*\d+(?:\.\d+)?s\b|\b\d+m\s*\d+s\b)/i;

const COMPLETED_TIMER_RE = /\b(?:done|finished|completed|took|passed|failed|ran in|elapsed)\b/i;

const ELAPSED_TIMER_RE = /(?:\(\s*\d+s\b|[·•]\s*\d+(?:\.\d+)?s\b|\b\d+m\s*\d+s\b)/i;

const NEEDS_INPUT_RE =
  /(allow once|allow for this session|allow always|do you want to (?:proceed|run|continue|apply|overwrite)|press enter to (?:continue|confirm|select)|\[y\/n\]|\(y\/n\)|choose an option|select an option|waiting for (?:approval|confirmation|input)|enter to select)/i;

const IDLE_PROMPT_RE = /^(?:[$%#❯›>]|.+[$%#❯›>])\s*$/;

export function classifySurfaceRole(
  surface: Pick<SurfaceSummary, 'ref' | 'title' | 'type'>,
  sidebar?: SidebarMetadata
): SurfaceRole {
  if (surface.type === 'agent-session') return 'agent';
  if (sidebar?.agents?.some((a) => a.surfaceRef && a.surfaceRef === surface.ref)) {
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

  const tail12 = lines.slice(-12);
  const tail6 = lines.slice(-6);
  const lastLine = lines[lines.length - 1] ?? '';

  // Active spinner or explicit working status bar takes top priority
  if (tail6.some((line) => SPINNER_RE.test(line))) {
    return 'working';
  }
  if (tail6.some((line) => INTERRUPT_HINT_RE.test(line) || PROGRESS_LINE_RE.test(line))) {
    return 'working';
  }
  if (
    tail6.some(
      (line) =>
        ELAPSED_TIMER_RE.test(line) &&
        !COMPLETED_TIMER_RE.test(line) &&
        !IDLE_PROMPT_RE.test(line) &&
        !line.endsWith('.')
    )
  ) {
    return 'working';
  }

  // Explicit interactive confirmation / selection prompt near bottom
  if (tail12.some((line) => NEEDS_INPUT_RE.test(line))) {
    return 'needs_input';
  }

  // Recent output change on an active surface indicates live streaming/progress
  if (options.recentlyChanged) {
    return 'working';
  }

  if (IDLE_PROMPT_RE.test(lastLine)) {
    return 'idle';
  }

  return 'idle';
}
