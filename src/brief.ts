import type {
  AgentBrief,
  BriefActivityItem,
  BriefChoice,
  BriefHighlight,
  BriefPhase,
  NotificationItem,
  WorkspaceSummary,
} from './types.ts';

// Strips ANSI CSI/OSC/single-char escape sequences and carriage returns
export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

const BOX_ONLY_RE = /^[\s╭╮╰╯─━═┃│┌┐└┘├┤┬┴┼▀▄█▌▐░▒▓·•]+$/;
const SPINNER_ONLY_RE = /^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⠁⠂⠄⡀⢀⠠⠐⠈*·.]+$/;
const FOOTER_CHROME_RE =
  /(\?\s+for\s+shortcuts|shift\+tab\s+to\s+cycle|ctrl\+c\s+to\s+interrupt|esc\s+to\s+interrupt|bypass\s+permissions|auto-accept\s+edits|tokens?\s+left|context\s+left|press\s+enter\s+to\s+send)/i;
const USER_PROMPT_RE = /^(?:❯|›|»|You:)\s+(.+)$/i;
const BARE_PROMPT_RE = /^(?:❯|›|»|>|\$|%)\s*$/;
const SHELL_PROMPT_RE = /^[^\s@]+@[^\s:]+.*[%$#]\s+(.*)$/;
const YES_NO_PROMPT_RE =
  /(allow\s+this\s+command|do\s+you\s+want\s+to|allow\s+running|approve\??|proceed\??|continue\??|confirm\??|run\s+this\s+command|\[y\/n\]|\(y\/n\)|\[yes\/no\])/i;
const COMMAND_HINT_RE =
  /^(?:\$\s+|Bash\(|npm\s|npx\s|pnpm\s|yarn\s|node\s|python|pytest|cargo\s|go\s|git\s|docker\s|kubectl\s|make\s|rm\s|mv\s|cp\s|prisma\s|uv\s|bun\s)/i;

function isChromeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (BOX_ONLY_RE.test(trimmed)) return true;
  if (SPINNER_ONLY_RE.test(trimmed)) return true;
  if (FOOTER_CHROME_RE.test(trimmed)) return true;
  return false;
}

function cleanBullet(line: string): string {
  return line
    .trim()
    .replace(/^[●⏺✦◆▸▹•\-*]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateLine(text: string, max = 160): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function extractPendingPrompt(
  cleanLines: string[]
): AgentBrief['pendingPrompt'] | undefined {
  const tail = cleanLines.slice(-24);
  if (tail.length === 0) return undefined;

  let questionIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (YES_NO_PROMPT_RE.test(tail[i])) {
      questionIdx = i;
      break;
    }
  }

  // Also check for numbered approval menu (e.g. "1. Yes" / "2. No")
  const hasNumberedYes = tail.some((l) => /^\s*1[.)]\s*yes\b/i.test(l));
  const hasNumberedNo = tail.some((l) => /^\s*[23][.)]\s*(?:no|cancel|deny|reject)\b/i.test(l));

  if (questionIdx === -1 && !(hasNumberedYes && hasNumberedNo)) {
    return undefined;
  }

  const questionLine =
    questionIdx >= 0
      ? tail[questionIdx].trim()
      : tail.find((l) => /\?$/.test(l.trim()))?.trim() || 'Waiting for your confirmation';

  // Look right above the question for a command being requested
  let command: string | undefined;
  const searchEnd = questionIdx >= 0 ? questionIdx : tail.length;
  for (let i = searchEnd - 1; i >= Math.max(0, searchEnd - 6); i--) {
    const raw = tail[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (
      COMMAND_HINT_RE.test(trimmed) ||
      (/^\s{2,}\S/.test(raw) && !/^[●⏺✦•✓✔✗]/.test(trimmed) && !/\?$/.test(trimmed))
    ) {
      command = trimmed.replace(/^\$\s+/, '');
      break;
    }
  }

  const choices: BriefChoice[] =
    hasNumberedYes && hasNumberedNo
      ? [
          { label: 'Approve (1)', sendText: '1', submit: true, tone: 'primary' },
          { label: 'Decline (3)', sendText: '3', submit: true, tone: 'neutral' },
        ]
      : [
          { label: 'Approve', sendText: 'y', submit: true, tone: 'primary' },
          { label: 'Decline', sendText: 'n', submit: true, tone: 'neutral' },
        ];

  return {
    question: truncateLine(questionLine, 140),
    command: command ? truncateLine(command, 140) : undefined,
    choices,
  };
}

function extractHighlights(
  cleanLines: string[],
  workspace?: WorkspaceSummary
): BriefHighlight[] {
  const highlights: BriefHighlight[] = [];
  const seen = new Set<string>();
  const add = (label: string, tone: BriefHighlight['tone'] = 'neutral') => {
    const key = label.toLowerCase();
    if (seen.has(key) || !label.trim()) return;
    seen.add(key);
    highlights.push({ label, tone });
  };

  // Test counts from terminal output
  for (let i = cleanLines.length - 1; i >= Math.max(0, cleanLines.length - 60); i--) {
    const line = cleanLines[i];
    const failMatch = line.match(/\b(\d+)\s+failed\b/i);
    if (failMatch && Number(failMatch[1]) > 0) {
      add(`${failMatch[1]} failed`, 'warn');
      break;
    }
    const ratioMatch = line.match(/\b(\d+\/\d+)\s+(?:tests?\s+)?passed\b/i);
    if (ratioMatch) {
      add(`${ratioMatch[1]} passed`, 'good');
      break;
    }
    const passMatch = line.match(/\b(\d+)\s+(?:tests?\s+)?passed\b/i);
    if (passMatch) {
      add(`${passMatch[1]} passed`, 'good');
      break;
    }
  }

  // Touched files count (high-level fact, not code diff)
  const touchedFiles = new Set<string>();
  for (const line of cleanLines.slice(-80)) {
    const fileAction = line.match(
      /(?:Updated|Modified|Created|Edited|Wrote|Deleted)\s+([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/i
    );
    if (fileAction) touchedFiles.add(fileAction[1]);
    const explicitFiles = line.match(/\b(\d+)\s+files?\s+(?:changed|updated|modified)\b/i);
    if (explicitFiles && touchedFiles.size === 0) {
      add(`${explicitFiles[1]} files updated`, 'neutral');
    }
  }
  if (touchedFiles.size > 0) {
    add(
      `${touchedFiles.size} ${touchedFiles.size === 1 ? 'file' : 'files'} touched`,
      'neutral'
    );
  }

  if (workspace?.sidebar.prLabel || workspace?.sidebar.pr) {
    add(workspace.sidebar.prLabel || workspace.sidebar.pr || '', 'accent');
  }
  if (workspace?.sidebar.gitBranch) {
    add(
      workspace.sidebar.gitDirty
        ? `${workspace.sidebar.gitBranch} · dirty`
        : workspace.sidebar.gitBranch,
      'neutral'
    );
  }
  if (workspace?.sidebar.progressLabel) {
    add(workspace.sidebar.progressLabel, 'accent');
  }
  if (workspace?.sidebar.ports && workspace.sidebar.ports.length > 0) {
    add(`:${workspace.sidebar.ports.slice(0, 2).join(', :')}`, 'neutral');
  }

  return highlights.slice(0, 5);
}

function buildQuickReplies(
  phase: BriefPhase,
  pendingPrompt?: AgentBrief['pendingPrompt']
): BriefChoice[] {
  if (phase === 'needs_decision') {
    const base = pendingPrompt?.choices ?? [
      { label: 'Approve', sendText: 'y', submit: true, tone: 'primary' as const },
      { label: 'Decline', sendText: 'n', submit: true, tone: 'neutral' as const },
    ];
    return [
      ...base,
      { label: 'Esc', sendKey: 'escape', tone: 'neutral' },
      { label: '^C', sendKey: 'ctrl+c', tone: 'danger' },
    ];
  }

  if (phase === 'working') {
    return [
      { label: 'Status?', sendText: 'Give me a brief status update.', submit: true, tone: 'neutral' },
      { label: 'Esc', sendKey: 'escape', tone: 'neutral' },
      { label: 'Stop (^C)', sendKey: 'ctrl+c', tone: 'danger' },
    ];
  }

  return [
    { label: 'Continue', sendText: 'Continue with the next step.', submit: true, tone: 'primary' },
    { label: 'Run tests', sendText: 'Run the test suite and report the results.', submit: true, tone: 'neutral' },
    { label: 'Summarize', sendText: 'Briefly summarize what you finished and what is next.', submit: true, tone: 'neutral' },
    { label: 'Commit', sendText: 'Review your changes and commit with a clear message.', submit: true, tone: 'neutral' },
  ];
}

export function extractAgentBrief(params: {
  text: string;
  workspace?: WorkspaceSummary;
  notifications?: NotificationItem[];
}): AgentBrief {
  const stripped = stripAnsi(params.text || '');
  const rawLines = stripped.split('\n');
  const rawLineCount = rawLines.filter((l) => l.trim().length > 0).length;

  const cleanLines: string[] = [];
  for (const line of rawLines) {
    if (!isChromeLine(line)) {
      cleanLines.push(line.replace(/\s+$/g, ''));
    }
  }

  const ws = params.workspace;
  const wsNotifs = (params.notifications ?? []).filter(
    (n) => ws && n.workspaceRef === ws.ref
  );
  const unreadNotifs = wsNotifs.filter((n) => !n.isRead);

  const pendingPrompt = extractPendingPrompt(cleanLines);

  // Locate the last user prompt boundary in the terminal transcript
  let lastUserPrompt: string | undefined;
  let lastPromptIdx = -1;
  for (let i = cleanLines.length - 1; i >= 0; i--) {
    const trimmed = cleanLines[i].trim();
    const m = trimmed.match(USER_PROMPT_RE);
    if (m && m[1] && !BARE_PROMPT_RE.test(trimmed)) {
      lastUserPrompt = truncateLine(m[1], 140);
      lastPromptIdx = i;
      break;
    }
    const sh = trimmed.match(SHELL_PROMPT_RE);
    if (sh && sh[1]?.trim()) {
      lastUserPrompt = truncateLine(sh[1].trim(), 140);
      lastPromptIdx = i;
      break;
    }
  }

  // Extract substantive agent lines after last user prompt (or from tail)
  const sliceStart = lastPromptIdx >= 0 ? lastPromptIdx + 1 : Math.max(0, cleanLines.length - 28);
  const candidateLines = cleanLines
    .slice(sliceStart)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !BARE_PROMPT_RE.test(l));

  // Filter out the pending question/command lines from summaryLines so they aren't duplicated
  const summaryPool = candidateLines.filter((l) => {
    if (pendingPrompt) {
      if (l === pendingPrompt.question) return false;
      if (pendingPrompt.command && l.includes(pendingPrompt.command)) return false;
      if (/^\s*[1-3][.)]\s*(?:yes|no|cancel|deny|allow)/i.test(l)) return false;
    }
    return true;
  });

  // Deduplicate and take the most readable summary lines (up to 5)
  const summaryLines: string[] = [];
  const seenSummary = new Set<string>();
  const picked = summaryPool.length > 5 ? summaryPool.slice(-5) : summaryPool;
  for (const line of picked) {
    const cleaned = truncateLine(cleanBullet(line), 160);
    if (!cleaned || seenSummary.has(cleaned.toLowerCase())) continue;
    seenSummary.add(cleaned.toLowerCase());
    summaryLines.push(cleaned);
  }

  // Fallback to unread notification body or latest sidebar log if terminal has little prose
  if (summaryLines.length === 0) {
    const firstNotif = unreadNotifs[0] ?? wsNotifs[0];
    if (firstNotif?.body) summaryLines.push(truncateLine(firstNotif.body, 160));
    else if (firstNotif?.title) summaryLines.push(truncateLine(firstNotif.title, 160));
    const latestLog = ws?.sidebar.logs?.[ws.sidebar.logs.length - 1];
    if (latestLog?.message && !seenSummary.has(latestLog.message.toLowerCase())) {
      summaryLines.push(truncateLine(latestLog.message, 160));
    }
  }

  // Determine manager-friendly phase
  let phase: BriefPhase = 'idle';
  if (pendingPrompt || ws?.status === 'needs_input') {
    phase = 'needs_decision';
  } else if (ws?.status === 'working') {
    phase = 'working';
  } else if (ws?.status === 'ended') {
    phase = 'ended';
  } else if (unreadNotifs.length > 0 || summaryLines.length > 0) {
    phase = 'ready';
  }

  // Craft a crisp 1-line headline
  let headline = 'Ready for next instruction';
  if (phase === 'needs_decision') {
    headline =
      pendingPrompt?.question ||
      unreadNotifs[0]?.title ||
      'Waiting for your decision';
  } else if (phase === 'working') {
    headline =
      ws?.sidebar.progressLabel ||
      summaryLines[summaryLines.length - 1] ||
      ws?.sidebar.logs?.[ws.sidebar.logs.length - 1]?.message ||
      'Working on current task…';
  } else if (phase === 'ended') {
    headline = 'Session ended';
  } else if (unreadNotifs[0]?.title) {
    headline = truncateLine(unreadNotifs[0].title, 96);
  } else if (summaryLines[0]) {
    headline = truncateLine(summaryLines[0], 96);
  } else if (ws?.sidebar.logs?.length) {
    headline = truncateLine(ws.sidebar.logs[ws.sidebar.logs.length - 1].message, 96);
  }

  // Build concise activity feed (notifications + sidebar logs + last user prompt)
  const activity: BriefActivityItem[] = [];
  if (lastUserPrompt) {
    activity.push({ kind: 'user', text: lastUserPrompt });
  }
  for (const log of (ws?.sidebar.logs ?? []).slice(-4)) {
    activity.push({
      kind: 'milestone',
      text: truncateLine(log.message, 140),
      time: log.timestamp,
    });
  }
  for (const n of wsNotifs.slice(0, 3)) {
    const text = n.body ? `${n.title} — ${n.body}` : n.title;
    activity.push({
      kind: 'notification',
      text: truncateLine(text, 140),
      time: n.timestamp,
    });
  }
  if (activity.length === 0 && summaryLines.length > 0) {
    activity.push({
      kind: 'agent',
      text: summaryLines[summaryLines.length - 1],
    });
  }

  return {
    phase,
    headline: truncateLine(headline, 110),
    lastUserPrompt,
    summaryLines,
    pendingPrompt,
    highlights: extractHighlights(cleanLines, ws),
    activity: activity.slice(-6),
    quickReplies: buildQuickReplies(phase, pendingPrompt),
    rawLineCount,
  };
}
