import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RealCmuxClient,
  classifyCmuxError,
  computeStateRevision,
  deriveWorkspaceStatus,
  normalizeNotifications,
  normalizePaneGeometry,
  normalizeSidebarState,
  normalizeTree,
  parseSidebarState,
  parseSidebarStateText,
  sanitizeErrorMessage,
} from '../src/cmux.ts';
import { loadConfig } from '../src/config.ts';

test('normalizeNotifications handles wrapped and raw notification arrays', () => {
  const result = normalizeNotifications({
    notifications: [
      {
        notification_id: 'n-1',
        title: 'Claude needs approval',
        body: 'Run tests?',
        workspace_id: 'workspace:1',
        surface_id: 'surface:2',
        is_read: false,
      },
      {
        id: 'n-2',
        title: 'Done',
        workspace_ref: 'workspace:2',
        read: true,
      },
    ],
  });

  assert.equal(result.length, 2);
  assert.equal(result[0].id, 'n-1');
  assert.equal(result[0].workspaceRef, 'workspace:1');
  assert.equal(result[0].surfaceRef, 'surface:2');
  assert.equal(result[0].isRead, false);
  assert.equal(result[1].isRead, true);
});

test('normalizeSidebarState extracts branch, cwd, ports, agents, progress, logs from JSON', () => {
  const sidebar = normalizeSidebarState({
    focused_cwd: '/Users/dev/app',
    git_branch: 'feat/pwa',
    git_dirty: true,
    ports: [3000, { port: 4380 }],
    progress: { value: 0.5, label: 'Halfway' },
    agents: [{ kind: 'claude', status: 'needs_input', surface_ref: 'surface:1' }],
    logs: [{ level: 'info', source: 'claude', message: 'Waiting for confirmation' }],
  });

  assert.equal(sidebar.available, true);
  assert.equal(sidebar.cwd, '/Users/dev/app');
  assert.equal(sidebar.gitBranch, 'feat/pwa');
  assert.equal(sidebar.gitDirty, true);
  assert.deepEqual(sidebar.ports, [3000, 4380]);
  assert.equal(sidebar.progress, 0.5);
  assert.equal(sidebar.progressLabel, 'Halfway');
  assert.equal(sidebar.agents[0].status, 'needs_input');
  assert.equal(sidebar.logs[0].message, 'Waiting for confirmation');
});

test('parseSidebarStateText parses cmux 0.65.2 multiline key=value sidebar-state output', () => {
  const fixture = [
    'tab=7D1E2F4A-1111-2222-3333-444455556666',
    'color=#34d399',
    'cwd=/Users/dev/workspace/relay',
    'focused_cwd=/Users/dev/workspace/relay/src',
    'focused_panel=surface:1',
    'git_branch=feat/auth-cleanup dirty',
    'pr=#142 open https://github.com/org/repo/pull/142',
    'pr_label=PR #142',
    'ports=3000,4380',
    'progress=0.75 Running test suite',
    'status_count=2',
    '  claude=Needs approval (color=#f59e0b)',
    '  build: passing',
    'meta_block_count=0',
    'log_count=2',
    '  [info] [claude] Updated auth middleware',
    '  [warn] Waiting for confirmation',
  ].join('\n');

  const parsed = parseSidebarState(fixture);
  assert.equal(parsed.available, true);
  assert.equal(parsed.cwd, '/Users/dev/workspace/relay/src');
  assert.equal(parsed.gitBranch, 'feat/auth-cleanup');
  assert.equal(parsed.gitDirty, true);
  assert.equal(parsed.pr, '#142 open https://github.com/org/repo/pull/142');
  assert.equal(parsed.prLabel, 'PR #142');
  assert.deepEqual(parsed.ports, [3000, 4380]);
  assert.equal(parsed.progress, 0.75);
  assert.equal(parsed.progressLabel, 'Running test suite');
  assert.equal(parsed.statuses.length, 2);
  assert.equal(parsed.statuses[0].key, 'claude');
  assert.equal(parsed.statuses[0].value, 'Needs approval');
  assert.equal(parsed.agents[0].kind, 'claude');
  assert.equal(parsed.agents[0].status, 'needs_input');
  assert.equal(parsed.logs.length, 2);
  assert.equal(parsed.logs[0].source, 'claude');
  assert.equal(parsed.logs[0].message, 'Updated auth middleware');
  assert.equal(parsed.logs[1].level, 'warn');

  const cleanFixture = [
    'tab=abc',
    'cwd=/tmp/repo',
    'focused_cwd=unknown',
    'git_branch=main clean',
    'ports=none',
    'progress=none',
  ].join('\n');
  const cleanParsed = parseSidebarStateText(cleanFixture);
  assert.equal(cleanParsed.available, true);
  assert.equal(cleanParsed.cwd, '/tmp/repo');
  assert.equal(cleanParsed.gitBranch, 'main');
  assert.equal(cleanParsed.gitDirty, false);
  assert.deepEqual(cleanParsed.ports, []);
  assert.equal(cleanParsed.progress, null);
});

test('deriveWorkspaceStatus reports unknown when sidebar is unavailable and no unread notifications', () => {
  const unavailable = parseSidebarState('');
  assert.equal(unavailable.available, false);
  assert.equal(deriveWorkspaceStatus(unavailable, 0), 'unknown');
  assert.equal(deriveWorkspaceStatus(unavailable, 1), 'needs_input');
});

test('normalizeTree combines tree, notifications, and sidebar status', () => {
  const notifications = normalizeNotifications([
    {
      id: 'n-1',
      title: 'Attention',
      workspace_ref: 'workspace:1',
      is_read: false,
    },
  ]);

  const sidebars = new Map([
    [
      'workspace:1',
      normalizeSidebarState({
        cwd: '/Users/dev/repo',
        git_branch: 'main',
        agents: [{ kind: 'codex', status: 'working' }],
      }),
    ],
  ]);

  const workspaces = normalizeTree(
    {
      windows: [
        {
          ref: 'window:1',
          workspaces: [
            {
              ref: 'workspace:1',
              title: 'backend',
              selected: true,
              panes: [
                {
                  ref: 'pane:1',
                  focused: true,
                  surfaces: [
                    {
                      ref: 'surface:1',
                      title: 'codex',
                      type: 'terminal',
                      selected: true,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    notifications,
    sidebars
  );

  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].title, 'backend');
  assert.equal(workspaces[0].unreadCount, 1);
  assert.equal(workspaces[0].status, 'needs_input');
  assert.equal(workspaces[0].sidebar.gitBranch, 'main');
  assert.equal(workspaces[0].surfaces[0].ref, 'surface:1');

  const rev1 = computeStateRevision(
    { ok: true, mockMode: false, cmuxReachable: true },
    workspaces,
    notifications
  );
  const rev2 = computeStateRevision(
    { ok: true, mockMode: false, cmuxReachable: true },
    workspaces,
    notifications
  );
  assert.equal(rev1, rev2);
});

test('sanitizeErrorMessage redacts secrets and classifyCmuxError maps failure causes', () => {
  const sanitized = sanitizeErrorMessage('failed with password super-secret-pw\nnext line', [
    'super-secret-pw',
  ]);
  assert.equal(sanitized.includes('super-secret-pw'), false);
  assert.match(sanitized, /\[REDACTED\]/);

  assert.equal(classifyCmuxError('ENOENT socket not found').errorCode, 'missing_socket');
  assert.equal(
    classifyCmuxError('access denied', { socketMode: 'cmuxOnly' }).errorCode,
    'cmux_only'
  );
  assert.equal(classifyCmuxError('invalid password').errorCode, 'bad_password');
  assert.equal(classifyCmuxError('Invalid JSON from cmux tree').errorCode, 'parse_error');
  assert.equal(classifyCmuxError('cmux ping timed out after 3000ms').errorCode, 'timeout');
});

test('normalizePaneGeometry maps pane columns and rows to all surface refs and ids', () => {
  const geom = normalizePaneGeometry({
    panes: [
      {
        ref: 'pane:1',
        columns: 118,
        rows: 44,
        surface_refs: ['surface:1', 'surface:2'],
        surface_ids: ['UUID-1', 'UUID-2'],
        selected_surface_ref: 'surface:1',
      },
      {
        ref: 'pane:2',
        cols: 160,
        height: 50,
        surfaces: [{ ref: 'surface:3', id: 'UUID-3' }],
      },
      {
        ref: 'pane:invalid',
        columns: 0,
        surface_refs: ['surface:99'],
      },
    ],
  });

  assert.deepEqual(geom.get('surface:1'), { columns: 118, rows: 44 });
  assert.deepEqual(geom.get('surface:2'), { columns: 118, rows: 44 });
  assert.deepEqual(geom.get('UUID-1'), { columns: 118, rows: 44 });
  assert.deepEqual(geom.get('surface:3'), { columns: 160, rows: 50 });
  assert.deepEqual(geom.get('UUID-3'), { columns: 160, rows: 50 });
  assert.equal(geom.has('surface:99'), false);
});

test('RealCmuxClient startEventStream survives missing binary cleanly and stops without leaks', async () => {
  const config = loadConfig({
    CMUX_BIN: '/nonexistent/path/to/cmux-binary',
    MOCK_MODE: '0',
    BRIDGE_TOKEN: 'test-token',
  });
  const client = new RealCmuxClient(config);
  const stop = client.startEventStream(() => {});
  await new Promise((r) => setTimeout(r, 60));
  stop();
  await client.dispose();
  assert.ok(true);
});

test('RealCmuxClient backs off pane.list after errors and empty misses to avoid doubling RPC pressure', async () => {
  const config = loadConfig({
    CMUX_BIN: '/nonexistent/path/to/cmux-binary',
    MOCK_MODE: '0',
    BRIDGE_TOKEN: 'test-token',
  });
  const client = new RealCmuxClient(config);
  let paneListCalls = 0;
  let paneListBehavior: 'error' | 'empty' = 'error';

  const internal = client as unknown as {
    trySocketRead: (
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
      priority: string
    ) => Promise<{ ok: true; result: unknown } | { ok: false; unsupported?: boolean }>;
  };
  internal.trySocketRead = async (method) => {
    if (method === 'pane.list') {
      paneListCalls += 1;
      if (paneListBehavior === 'error') {
        throw new Error('rate limit exceeded');
      }
      return { ok: true, result: { panes: [] } };
    }
    if (method === 'surface.read_text') {
      return { ok: true, result: { text: 'agy > ' } };
    }
    return { ok: false };
  };

  try {
    // 1. After a pane.list error, immediate follow-up readScreen should NOT re-query pane.list
    await client.readScreen({ workspace: 'workspace:1', surface: 'surface:1', lines: 200 });
    await client.readScreen({ workspace: 'workspace:1', surface: 'surface:1', lines: 200 });
    assert.equal(paneListCalls, 1, 'Expected pane.list error backoff to prevent repeated lookups');

    // 2. After an empty pane.list response (miss), immediate follow-up readScreen should NOT re-query pane.list
    paneListBehavior = 'empty';
    await client.readScreen({ workspace: 'workspace:2', surface: 'surface:2', lines: 200 });
    await client.readScreen({ workspace: 'workspace:2', surface: 'surface:2', lines: 200 });
    assert.equal(paneListCalls, 2, 'Expected pane.list miss TTL to prevent repeated lookups');
  } finally {
    await client.dispose();
  }
});
