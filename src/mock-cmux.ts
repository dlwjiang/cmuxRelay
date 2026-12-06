import { computeStateRevision, hashText } from './cmux.ts';
import type {
  CmuxClient,
  CmuxEventFrame,
  HealthStatus,
  NewWorkspaceOptions,
  NotificationItem,
  ScreenSnapshot,
  SendKeyOptions,
  SendTextOptions,
  StateSnapshot,
  WorkspaceSummary,
} from './types.ts';

const MAX_MOCK_SCREEN_LINES = 500;
const MAX_MOCK_SCREEN_BYTES = 64 * 1024;
const MAX_MOCK_WORKSPACES = 20;

function trimMockScreen(text: string): string {
  const lines = text.split('\n');
  let out = lines.length > MAX_MOCK_SCREEN_LINES ? lines.slice(-MAX_MOCK_SCREEN_LINES).join('\n') : text;
  if (Buffer.byteLength(out, 'utf8') > MAX_MOCK_SCREEN_BYTES) {
    out = out.slice(-MAX_MOCK_SCREEN_BYTES);
  }
  return out;
}

export class MockCmuxClient implements CmuxClient {
  private workspaces: WorkspaceSummary[];
  private notifications: NotificationItem[];
  private screens: Map<string, string>;
  private listeners = new Set<(event: CmuxEventFrame) => void>();
  private nextWorkspaceNum = 3;
  private nextSurfaceNum = 4;
  private seq = 1;

  constructor() {
    this.workspaces = [
      {
        ref: 'workspace:1',
        windowRef: 'window:1',
        title: 'api-refactor',
        selected: true,
        active: true,
        unreadCount: 1,
        status: 'needs_input',
        sidebar: {
          available: true,
          cwd: process.cwd(),
          gitBranch: 'feat/auth-cleanup',
          gitDirty: true,
          pr: '#142 open',
          prLabel: 'PR #142',
          ports: [3000],
          progress: 0.72,
          progressLabel: '3/4 checks',
          statuses: [{ key: 'agent', value: 'Needs approval' }],
          agents: [
            {
              kind: 'claude',
              status: 'needs_input',
              lastActivityAt: new Date().toISOString(),
              surfaceRef: 'surface:1',
            },
          ],
          logs: [
            {
              level: 'info',
              source: 'claude',
              message: 'Updated 3 files in src/auth/. Waiting to run test suite.',
              timestamp: new Date().toISOString(),
            },
          ],
        },
        surfaces: [
          {
            ref: 'surface:1',
            title: 'claude — api-refactor',
            type: 'terminal',
            columns: 120,
            rows: 36,
            selected: true,
            focused: true,
            paneRef: 'pane:1',
            workspaceRef: 'workspace:1',
            windowRef: 'window:1',
          },
          {
            ref: 'surface:2',
            title: 'shell',
            type: 'terminal',
            columns: 100,
            rows: 36,
            selected: false,
            focused: false,
            paneRef: 'pane:2',
            workspaceRef: 'workspace:1',
            windowRef: 'window:1',
          },
        ],
      },
      {
        ref: 'workspace:2',
        windowRef: 'window:1',
        title: 'mobile-pwa',
        selected: false,
        active: false,
        unreadCount: 0,
        status: 'working',
        sidebar: {
          available: true,
          cwd: process.cwd(),
          gitBranch: 'main',
          gitDirty: false,
          ports: [4380],
          progress: 0.4,
          progressLabel: 'Running tests',
          statuses: [{ key: 'agent', value: 'Working' }],
          agents: [
            {
              kind: 'codex',
              status: 'working',
              lastActivityAt: new Date().toISOString(),
              surfaceRef: 'surface:3',
            },
          ],
          logs: [
            {
              level: 'info',
              source: 'codex',
              message: 'Building SSE reconnect tests',
              timestamp: new Date().toISOString(),
            },
          ],
        },
        surfaces: [
          {
            ref: 'surface:3',
            title: 'codex — mobile-pwa',
            type: 'terminal',
            columns: 120,
            rows: 36,
            selected: true,
            focused: true,
            paneRef: 'pane:3',
            workspaceRef: 'workspace:2',
            windowRef: 'window:1',
          },
        ],
      },
    ];

    this.notifications = [
      {
        id: 'notif-1',
        title: 'Claude Code needs approval',
        subtitle: 'api-refactor · surface:1',
        body: 'Allow running `npm test` in workspace api-refactor?',
        workspaceRef: 'workspace:1',
        surfaceRef: 'surface:1',
        isRead: false,
        timestamp: new Date().toISOString(),
      },
    ];

    this.screens = new Map<string, string>([
      [
        'surface:1',
        [
          '● Updated src/auth/session.ts (+28 -11)',
          '● Updated src/auth/middleware.ts (+14 -4)',
          '',
          'Claude wants to run a shell command:',
          '  npm test -- --runInBand',
          '',
          'Allow this command? [y/N]',
        ].join('\n'),
      ],
      [
        'surface:2',
        [
          'dev@mac api-refactor % git status -sb',
          '## feat/auth-cleanup',
          ' M src/auth/session.ts',
          ' M src/auth/middleware.ts',
          'dev@mac api-refactor % ',
        ].join('\n'),
      ],
      [
        'surface:3',
        [
          'Codex > implementing SSE reconnect + heartbeat handling...',
          '  ✓ tests/auth.test.ts (4 passed)',
          '  ▸ running tests/server.test.ts...',
        ].join('\n'),
      ],
    ]);
  }

  private emit(
    name: string,
    category = 'mock',
    target?: { workspaceRef?: string; surfaceRef?: string }
  ): void {
    const frame: CmuxEventFrame = {
      seq: this.seq++,
      name,
      category,
      ...(target?.workspaceRef ? { workspaceRef: target.workspaceRef } : {}),
      ...(target?.surfaceRef ? { surfaceRef: target.surfaceRef } : {}),
      receivedAt: new Date().toISOString(),
    };
    for (const listener of this.listeners) {
      listener(frame);
    }
  }

  resizeSurface(surfaceRef: string, columns: number, rows?: number): void {
    for (const ws of this.workspaces) {
      const surf = ws.surfaces.find((s) => s.ref === surfaceRef);
      if (surf) {
        surf.columns = Math.round(columns);
        if (typeof rows === 'number' && rows > 0) surf.rows = Math.round(rows);
        this.emit('pane.resized', 'pane', { workspaceRef: ws.ref, surfaceRef: surf.ref });
        return;
      }
    }
  }

  setScreenText(surfaceRef: string, text: string): void {
    this.screens.set(surfaceRef, trimMockScreen(text));
    const ws = this.workspaces.find((w) => w.surfaces.some((s) => s.ref === surfaceRef));
    this.emit('surface.output', 'surface', { workspaceRef: ws?.ref, surfaceRef });
  }

  async getHealth(): Promise<HealthStatus> {
    return {
      ok: true,
      mockMode: true,
      cmuxReachable: true,
      socketMode: 'mock',
      socketPath: 'mock://cmux',
      socketState: 'mock',
      version: 'cmux-mock 0.65.2',
    };
  }

  async getState(): Promise<StateSnapshot> {
    for (const ws of this.workspaces) {
      ws.unreadCount = this.notifications.filter(
        (n) => !n.isRead && n.workspaceRef === ws.ref
      ).length;
    }
    const health = await this.getHealth();
    const workspaces = structuredClone(this.workspaces);
    const notifications = structuredClone(this.notifications);
    return {
      revision: computeStateRevision(health, workspaces, notifications),
      timestamp: new Date().toISOString(),
      health,
      workspaces,
      notifications,
    };
  }

  async readScreen(params: { workspace?: string; surface: string; lines?: number }): Promise<ScreenSnapshot> {
    const requestedLines = Math.max(20, Math.min(params.lines ?? 200, 1500));
    const rawText = this.screens.get(params.surface) ?? `(no mock output for ${params.surface})`;
    const split = rawText.split('\n');
    const truncated = split.length > requestedLines;
    const text = truncated ? split.slice(-requestedLines).join('\n') : rawText;
    let paneWidth: number | undefined;
    let paneHeight: number | undefined;
    for (const ws of this.workspaces) {
      const surf = ws.surfaces.find((s) => s.ref === params.surface);
      if (surf) {
        paneWidth = surf.columns;
        paneHeight = surf.rows;
        break;
      }
    }
    return {
      workspaceRef: params.workspace,
      surfaceRef: params.surface,
      text,
      lines: requestedLines,
      ...(paneWidth ? { paneWidth } : {}),
      ...(paneHeight ? { paneHeight } : {}),
      truncated,
      fetchedAt: new Date().toISOString(),
      hash: hashText(text),
    };
  }

  private hasSurface(surfaceRef: string): boolean {
    return this.workspaces.some((w) => w.surfaces.some((s) => s.ref === surfaceRef));
  }

  async sendText(options: SendTextOptions): Promise<void> {
    if (!this.hasSurface(options.surface)) {
      throw new Error(`Unknown mock surface: ${options.surface}`);
    }
    const prev = this.screens.get(options.surface) ?? '';
    const suffix = options.submit === false ? '' : '\n[mock] received prompt';
    const next = trimMockScreen(`${prev}\n> ${options.text}${suffix}`);
    this.screens.set(options.surface, next);
    this.emit('surface.input');
  }

  async sendKey(options: SendKeyOptions): Promise<void> {
    if (!this.hasSurface(options.surface)) {
      throw new Error(`Unknown mock surface: ${options.surface}`);
    }
    const prev = this.screens.get(options.surface) ?? '';
    const next = trimMockScreen(`${prev}\n[key:${options.key}]`);
    this.screens.set(options.surface, next);
    if (options.surface === 'surface:1' && ['y', 'enter'].includes(options.key.toLowerCase())) {
      const ws = this.workspaces.find((w) => w.ref === 'workspace:1');
      if (ws) {
        ws.status = 'working';
        if (ws.sidebar.agents[0]) ws.sidebar.agents[0].status = 'working';
      }
      for (const n of this.notifications) {
        if (n.surfaceRef === 'surface:1') n.isRead = true;
      }
    }
    this.emit('surface.key');
  }

  async selectWorkspace(workspace: string): Promise<void> {
    for (const ws of this.workspaces) {
      ws.selected = ws.ref === workspace;
      ws.active = ws.ref === workspace;
    }
    this.emit('workspace.selected');
  }

  async newWorkspace(options: NewWorkspaceOptions): Promise<{ raw: string }> {
    if (this.workspaces.length >= MAX_MOCK_WORKSPACES) {
      throw new Error(`Mock workspace limit reached (${MAX_MOCK_WORKSPACES})`);
    }
    const wsRef = `workspace:${this.nextWorkspaceNum++}`;
    const surfRef = `surface:${this.nextSurfaceNum++}`;
    this.workspaces.push({
      ref: wsRef,
      windowRef: 'window:1',
      title: options.name || wsRef,
      selected: false,
      active: false,
      unreadCount: 0,
      status: 'idle',
      sidebar: {
        available: true,
        cwd: options.cwd || process.cwd(),
        ports: [],
        progress: null,
        statuses: [],
        agents: [],
        logs: [],
      },
      surfaces: [
        {
          ref: surfRef,
          title: options.command || 'shell',
          type: 'terminal',
          columns: 120,
          rows: 36,
          selected: true,
          focused: true,
          paneRef: `pane:${this.nextSurfaceNum}`,
          workspaceRef: wsRef,
          windowRef: 'window:1',
        },
      ],
    });
    this.screens.set(surfRef, `$ ${options.command || 'zsh'}\n`);
    this.emit('workspace.created');
    return { raw: wsRef };
  }

  async closeSurface(params: { workspace?: string; surface: string }): Promise<void> {
    for (const ws of this.workspaces) {
      ws.surfaces = ws.surfaces.filter((s) => s.ref !== params.surface);
    }
    this.screens.delete(params.surface);
    this.emit('surface.closed');
  }

  async markNotificationRead(params: { id?: string; workspace?: string; all?: boolean }): Promise<void> {
    for (const n of this.notifications) {
      if (params.all || n.id === params.id || (params.workspace && n.workspaceRef === params.workspace)) {
        n.isRead = true;
      }
    }
    this.emit('notification.read', 'notification');
  }

  async dismissNotification(params: { id?: string; allRead?: boolean }): Promise<void> {
    if (params.allRead) {
      this.notifications = this.notifications.filter((n) => !n.isRead);
    } else if (params.id) {
      this.notifications = this.notifications.filter((n) => n.id !== params.id);
    }
    this.emit('notification.dismissed', 'notification');
  }

  async clearStatus(params: { workspace: string; key: string }): Promise<void> {
    const ws = this.workspaces.find((w) => w.ref === params.workspace);
    if (!ws) return;
    ws.sidebar.statuses = ws.sidebar.statuses.filter((s) => s.key !== params.key);
    this.emit('sidebar.updated');
  }

  startEventStream(onEvent: (event: CmuxEventFrame) => void): () => void {
    this.listeners.add(onEvent);
    return () => {
      this.listeners.delete(onEvent);
    };
  }

  async dispose(): Promise<void> {
    this.listeners.clear();
  }
}
