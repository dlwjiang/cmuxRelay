import assert from 'node:assert/strict';
import test from 'node:test';
import { extractAgentBrief, stripAnsi } from '../src/brief.ts';
import type { WorkspaceSummary } from '../src/types.ts';

const baseWorkspace: WorkspaceSummary = {
  ref: 'workspace:1',
  windowRef: 'window:1',
  title: 'api-refactor',
  selected: true,
  active: true,
  unreadCount: 1,
  status: 'needs_input',
  sidebar: {
    available: true,
    cwd: '/Users/dev/api',
    gitBranch: 'feat/auth-cleanup',
    gitDirty: true,
    pr: '#142 open',
    prLabel: 'PR #142',
    ports: [3000],
    progress: null,
    statuses: [{ key: 'agent', value: 'Needs approval' }],
    agents: [{ kind: 'claude', status: 'needs_input', surfaceRef: 'surface:1' }],
    logs: [{ level: 'info', source: 'claude', message: 'Updated auth middleware' }],
  },
  surfaces: [
    {
      ref: 'surface:1',
      title: 'claude',
      type: 'terminal',
      selected: true,
      focused: true,
      paneRef: 'pane:1',
      workspaceRef: 'workspace:1',
      windowRef: 'window:1',
    },
  ],
};

test('stripAnsi removes CSI and OSC escape codes cleanly', () => {
  const dirty = '\x1b[32m●\x1b[0m Updated \x1b]0;title\x07src/auth.ts\r\n';
  assert.equal(stripAnsi(dirty), '● Updated src/auth.ts\n');
});

test('extractAgentBrief detects pending approval prompt, command, summary, and highlights', () => {
  const screenText = [
    '❯ Refactor session cookies to be revocable',
    '╭────────────────────────────────────────╮',
    '│ ⠋ Thinking...                          │',
    '╰────────────────────────────────────────╯',
    '\x1b[32m●\x1b[0m Updated src/auth/session.ts (+28 -11)',
    '\x1b[32m●\x1b[0m Updated src/auth/middleware.ts (+14 -4)',
    '',
    'Claude wants to run a shell command:',
    '  npm test -- --runInBand',
    '',
    'Allow this command? [y/N]',
    '? for shortcuts · shift+tab to cycle',
  ].join('\n');

  const brief = extractAgentBrief({
    text: screenText,
    workspace: baseWorkspace,
    notifications: [
      {
        id: 'n-1',
        title: 'Claude Code needs approval',
        body: 'Allow running npm test?',
        workspaceRef: 'workspace:1',
        surfaceRef: 'surface:1',
        isRead: false,
      },
    ],
  });

  assert.equal(brief.phase, 'needs_decision');
  assert.equal(brief.lastUserPrompt, 'Refactor session cookies to be revocable');
  assert.equal(brief.pendingPrompt?.question, 'Allow this command? [y/N]');
  assert.equal(brief.pendingPrompt?.command, 'npm test -- --runInBand');
  assert.equal(brief.pendingPrompt?.choices[0]?.sendText, 'y');
  assert.ok(brief.summaryLines.some((l) => l.includes('Updated src/auth/session.ts')));
  assert.ok(brief.highlights.some((h) => h.label === '2 files touched'));
  assert.ok(brief.highlights.some((h) => h.label === 'PR #142'));
  assert.ok(brief.quickReplies.some((q) => q.label === 'Approve'));
});

test('extractAgentBrief produces manager-ready brief after agent finishes a task', () => {
  const doneWs: WorkspaceSummary = {
    ...baseWorkspace,
    status: 'idle',
    unreadCount: 0,
    sidebar: {
      ...baseWorkspace.sidebar,
      gitDirty: false,
      pr: undefined,
      prLabel: undefined,
      ports: [],
      logs: [{ level: 'info', source: 'codex', message: 'Completed SSE reconnect tests' }],
    },
  };

  const screenText = [
    '❯ Add SSE reconnect tests and verify everything passes',
    '● Added reconnect backoff test coverage in tests/server.test.ts',
    '● Verified all 14 passed with zero regressions.',
    '❯ ',
  ].join('\n');

  const brief = extractAgentBrief({ text: screenText, workspace: doneWs });

  assert.equal(brief.phase, 'ready');
  assert.equal(brief.pendingPrompt, undefined);
  assert.equal(brief.lastUserPrompt, 'Add SSE reconnect tests and verify everything passes');
  assert.match(brief.headline, /Added reconnect backoff test coverage/);
  assert.ok(brief.highlights.some((h) => h.label === '14 passed' && h.tone === 'good'));
  assert.ok(brief.quickReplies.some((q) => q.label === 'Continue'));
  assert.ok(brief.quickReplies.some((q) => q.label === 'Run tests'));
});
