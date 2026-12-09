import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';
import { loadConfig, validateStartupConfig } from '../src/config.ts';
import { MockCmuxClient } from '../src/mock-cmux.ts';
import { createBridgeServer, type BridgeServer } from '../src/server.ts';
import { AmbiguousMutationError } from '../src/types.ts';
import { BRIDGE_VERSION } from '../src/version.ts';

interface InMemoryResponse {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: string;
}

function createMockReqRes(
  reqPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    remoteAddress?: string;
  } = {}
) {
  const reqStream = new PassThrough();
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }

  const req = Object.assign(reqStream, {
    method: options.method ?? 'GET',
    url: reqPath,
    headers: { host: '127.0.0.1:4380', ...normalizedHeaders },
    socket: {
      encrypted: false,
      remoteAddress: options.remoteAddress ?? '127.0.0.1',
    },
  }) as unknown as http.IncomingMessage;

  if (options.body) {
    reqStream.end(options.body);
  } else {
    reqStream.end();
  }

  const resStream = new PassThrough();
  let statusCode = 200;
  const headers: Record<string, string | string[] | number | undefined> = {};

  const res = Object.assign(resStream, {
    headersSent: false,
    writeHead(code: number, hdrs?: Record<string, string | string[] | number>) {
      statusCode = code;
      this.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    flushHeaders() {
      this.headersSent = true;
    },
  }) as unknown as http.ServerResponse;

  return {
    req,
    res,
    resStream,
    getStatus: () => statusCode,
    headers,
  };
}

async function dispatch(
  bridge: BridgeServer,
  reqPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    remoteAddress?: string;
  } = {}
): Promise<InMemoryResponse> {
  const { req, res, resStream, getStatus, headers } = createMockReqRes(reqPath, options);
  const chunks: Buffer[] = [];
  const finished = new Promise<string>((resolve) => {
    resStream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    resStream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  await bridge.handleRequest(req, res);
  const body = await finished;
  return { status: getStatus(), headers, body };
}

test('validateStartupConfig fails closed in real mode without BRIDGE_TOKEN and blocks unsafe header-only non-loopback', () => {
  assert.throws(
    () => validateStartupConfig(loadConfig({ MOCK_MODE: '0' })),
    /Refusing to start unauthenticated/
  );
  assert.doesNotThrow(() =>
    validateStartupConfig(loadConfig({ MOCK_MODE: '0', BRIDGE_TOKEN: 'tok' }))
  );
  assert.doesNotThrow(() =>
    validateStartupConfig(loadConfig({ MOCK_MODE: '0', ALLOW_INSECURE_OPEN: '1' }))
  );
  assert.doesNotThrow(() => validateStartupConfig(loadConfig({ MOCK_MODE: '1' })));
  assert.throws(
    () =>
      validateStartupConfig(
        loadConfig({
          HOST: '0.0.0.0',
          ALLOW_INSECURE_OPEN: '1',
          ALLOWED_TAILSCALE_USERS: 'alice@example.com',
        })
      ),
    /non-loopback/
  );
});

test('bridge server handles revocable sessions, state, screen, send, key, workspace creation, SSE, and logout', async () => {
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    BRIDGE_TOKEN: 'secret-test-token',
    MOCK_MODE: '1',
    SCREEN_POLL_MS: '100',
    STATE_POLL_MS: '500',
  });
  const client = new MockCmuxClient();
  const bridge = createBridgeServer(config, client);

  // 1. Static PWA shell loads without auth; unlisted files return 404
  const indexRes = await dispatch(bridge, '/');
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.body, /cmux remote/);

  const unlistedRes = await dispatch(bridge, '/package.json');
  assert.equal(unlistedRes.status, 404);

  const manifestRes = await dispatch(bridge, '/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers['content-type'], 'application/manifest+json; charset=utf-8');

  // 2. Protected API rejects unauthenticated calls
  const unauthState = await dispatch(bridge, '/api/state');
  assert.equal(unauthState.status, 401);

  // 3. Health reports authRequired + unauthenticated
  const healthRes = await dispatch(bridge, '/api/health');
  const healthBefore = JSON.parse(healthRes.body);
  assert.equal(healthBefore.authRequired, true);
  assert.equal(healthBefore.authenticated, false);
  assert.equal(healthBefore.authCode, 'token_required');

  // 4. Login issues revocable HttpOnly session cookie (never raw BRIDGE_TOKEN)
  const loginRes = await dispatch(bridge, '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'secret-test-token' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = String(loginRes.headers['set-cookie'] ?? '');
  assert.ok(setCookie.includes('cmux_bridge_session='));
  assert.equal(setCookie.includes('secret-test-token'), false);
  const cookieHeader = setCookie.split(';')[0];

  // 5. Authenticated state read includes deterministic revision
  const stateRes = await dispatch(bridge, '/api/state', {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(stateRes.status, 200);
  const state = JSON.parse(stateRes.body);
  assert.equal(state.workspaces.length, 2);
  assert.equal(state.notifications.length, 1);
  assert.ok(typeof state.revision === 'string' && state.revision.length > 0);

  // 6. Send prompt + key updates mock screen
  const sendRes = await dispatch(bridge, '/api/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({
      workspace: 'workspace:1',
      surface: 'surface:1',
      text: 'Please summarize changes',
      submit: true,
    }),
  });
  assert.equal(sendRes.status, 200);

  const screenRes = await dispatch(bridge, '/api/screen?surface=surface:1', {
    headers: { Cookie: cookieHeader },
  });
  const screen = JSON.parse(screenRes.body);
  assert.match(screen.text, /Please summarize changes/);
  assert.equal(typeof screen.truncated, 'boolean');
  assert.equal(typeof screen.rev, 'number');
  assert.ok(screen.brief && typeof screen.brief.headline === 'string');
  assert.ok(Array.isArray(screen.brief.quickReplies) && screen.brief.quickReplies.length > 0);

  // Mock diff returns fixture without touching real local git repos
  const diffRes = await dispatch(bridge, '/api/diff?workspace=workspace:1', {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(diffRes.status, 200);
  const diffBody = JSON.parse(diffRes.body);
  assert.equal(diffBody.diffState, 'dirty');
  assert.match(diffBody.diff, /createSession/);

  // Unknown mock surface is rejected
  const badSurfRes = await dispatch(bridge, '/api/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({ surface: 'surface:999', text: 'nope' }),
  });
  assert.equal(badSurfRes.status, 500);

  const keyRes = await dispatch(bridge, '/api/key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({ workspace: 'workspace:1', surface: 'surface:1', key: 'y' }),
  });
  assert.equal(keyRes.status, 200);

  // 7. Create workspace
  const createRes = await dispatch(bridge, '/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({ name: 'new-agent', command: 'claude' }),
  });
  assert.equal(createRes.status, 201);

  // 8. SSE stream emits initial state + screen frames AND closes on logout
  const sse = createMockReqRes('/api/events?surface=surface:1&workspace=workspace:1', {
    headers: { Cookie: cookieHeader },
  });
  let sseRaw = '';
  const gotFrames = new Promise<void>((resolve) => {
    sse.resStream.on('data', (chunk) => {
      sseRaw += chunk.toString('utf8');
      if (sseRaw.includes('event: state') && sseRaw.includes('event: screen')) {
        resolve();
      }
    });
  });
  const sseEnded = new Promise<void>((resolve) => {
    sse.resStream.on('end', () => resolve());
  });
  await bridge.handleRequest(sse.req, sse.res);
  await gotFrames;
  assert.equal(sse.getStatus(), 200);
  assert.match(sseRaw, /event: state/);
  assert.match(sseRaw, /event: screen/);

  // 9. Logout revokes session AND terminates its active SSE stream
  const logoutRes = await dispatch(bridge, '/api/auth/logout', {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(logoutRes.status, 200);
  await sseEnded;

  const afterLogout = await dispatch(bridge, '/api/state', {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(afterLogout.status, 401);
  assert.equal(JSON.parse(afterLogout.body).code, 'session_expired');
});

test('bridge server enforces Host, CSRF Origin, Content-Type, and login rate limiting', async () => {
  const config = loadConfig({
    PORT: '0',
    BRIDGE_TOKEN: 'tok-123',
    MOCK_MODE: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  // Bad Host header rejected (DNS rebinding guard)
  const badHost = await dispatch(bridge, '/', { headers: { Host: 'evil.example:4380' } });
  assert.equal(badHost.status, 403);

  // Tailscale *.ts.net host allowed
  const tsHost = await dispatch(bridge, '/api/health', {
    headers: { Host: 'my-mac.tail1234.ts.net' },
  });
  assert.equal(tsHost.status, 200);

  // Cross-origin login blocked
  const csrfLogin = await dispatch(bridge, '/api/auth/login', {
    method: 'POST',
    headers: {
      Origin: 'https://attacker.example',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: 'tok-123' }),
  });
  assert.equal(csrfLogin.status, 403);

  // Sec-Fetch-Site: cross-site blocked on authenticated POST
  const csrfSend = await dispatch(bridge, '/api/send', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer tok-123',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ surface: 'surface:1', text: 'hi' }),
  });
  assert.equal(csrfSend.status, 200); // Bearer bypasses browser Origin checks

  // Non-JSON Content-Type (including prefix tricks like application/json-evil) rejected with 415
  const badCt = await dispatch(bridge, '/api/send', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer tok-123',
      'Content-Type': 'application/json-evil',
    },
    body: '{"surface":"surface:1","text":"hi"}',
  });
  assert.equal(badCt.status, 415);

  // Login rate limiting triggers 429 after 10 failures
  for (let i = 0; i < 10; i++) {
    const fail = await dispatch(bridge, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong' }),
    });
    assert.equal(fail.status, 401);
  }
  const throttled = await dispatch(bridge, '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'tok-123' }),
  });
  assert.equal(throttled.status, 429);
});

test('bridge server enforces ALLOWED_TAILSCALE_USERS on loopback and rejects spoofed non-loopback headers', async () => {
  const config = loadConfig({
    PORT: '0',
    ALLOWED_TAILSCALE_USERS: 'alice@example.com',
    BRIDGE_TOKEN: 'tok-abc',
    MOCK_MODE: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  // Wrong Tailscale user gets 403 even on /api/auth/login
  const deniedLogin = await dispatch(bridge, '/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Tailscale-User-Login': 'bob@example.com',
    },
    body: JSON.stringify({ token: 'tok-abc' }),
  });
  assert.equal(deniedLogin.status, 403);

  // Spoofed Tailscale header from non-loopback remoteAddress is ignored -> 403
  const spoofed = await dispatch(bridge, '/api/state', {
    remoteAddress: '192.168.1.42',
    headers: {
      Authorization: 'Bearer tok-abc',
      'Tailscale-User-Login': 'alice@example.com',
    },
  });
  assert.equal(spoofed.status, 403);

  // Valid loopback Tailscale header + valid Bearer succeeds
  const allowed = await dispatch(bridge, '/api/state', {
    remoteAddress: '127.0.0.1',
    headers: {
      Authorization: 'Bearer tok-abc',
      'Tailscale-User-Login': 'alice@example.com',
    },
  });
  assert.equal(allowed.status, 200);
});

test('bridge server maps AmbiguousMutationError to 504 outcomeUnknown and enforces SSE limits', async () => {
  const config = loadConfig({
    PORT: '0',
    MOCK_MODE: '1',
    MAX_SSE_CLIENTS: '1',
  });
  const client = new MockCmuxClient();
  client.sendKey = async () => {
    throw new AmbiguousMutationError('cmux send-key timed out');
  };
  const bridge = createBridgeServer(config, client);

  const keyRes = await dispatch(bridge, '/api/key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ surface: 'surface:1', key: 'y' }),
  });
  assert.equal(keyRes.status, 504);
  const parsed = JSON.parse(keyRes.body);
  assert.equal(parsed.outcomeUnknown, true);

  // First SSE connects; second hits MAX_SSE_CLIENTS=1 -> 429
  const sse1 = createMockReqRes('/api/events');
  await bridge.handleRequest(sse1.req, sse1.res);
  assert.equal(sse1.getStatus(), 200);

  const sse2 = await dispatch(bridge, '/api/events');
  assert.equal(sse2.status, 429);

  sse1.req.emit('close');
  sse1.resStream.end();
});

test('QR pairing enforces loopback-only creation, single-use redemption, and revocable cookies', async () => {
  const config = loadConfig({
    PORT: '0',
    BRIDGE_TOKEN: 'pair-secret-tok',
    MOCK_MODE: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  // 1. Proxied / remote requests cannot mint pairing codes
  const remoteMint = await dispatch(bridge, '/api/auth/pair/create', {
    method: 'POST',
    remoteAddress: '192.168.1.9',
    headers: { Authorization: 'Bearer pair-secret-tok' },
  });
  assert.equal(remoteMint.status, 403);

  const proxiedMint = await dispatch(bridge, '/api/auth/pair/create', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer pair-secret-tok',
      'Tailscale-User-Login': 'alice@example.com',
    },
  });
  assert.equal(proxiedMint.status, 403);

  // 2. Unauthenticated local loopback request cannot mint pairing code
  const unauthMint = await dispatch(bridge, '/api/auth/pair/create', {
    method: 'POST',
  });
  assert.equal(unauthMint.status, 401);

  // 3. Authenticated direct loopback mints a single-use code
  const mintRes = await dispatch(bridge, '/api/auth/pair/create', {
    method: 'POST',
    headers: { Authorization: 'Bearer pair-secret-tok' },
  });
  assert.equal(mintRes.status, 200);
  const { code } = JSON.parse(mintRes.body);
  assert.ok(typeof code === 'string' && code.length >= 20);

  // 4. First redemption succeeds and issues revocable HttpOnly session cookie
  const redeem1 = await dispatch(bridge, '/api/auth/pair/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(redeem1.status, 200);
  const cookieHeader = String(redeem1.headers['set-cookie'] ?? '').split(';')[0];
  assert.ok(cookieHeader.includes('cmux_bridge_session='));
  assert.equal(cookieHeader.includes('pair-secret-tok'), false);

  // 5. Session cookie accesses protected API
  const stateRes = await dispatch(bridge, '/api/state', {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(stateRes.status, 200);

  // 6. Second redemption of same pairing code fails (strictly single-use)
  const redeem2 = await dispatch(bridge, '/api/auth/pair/redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(redeem2.status, 401);
  assert.equal(JSON.parse(redeem2.body).code, 'pairing_invalid');
});

test('bridge enriches surface roles/activity, bubbles working state to workspace, and toggles caffeinate', async () => {
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    BRIDGE_TOKEN: 'activity-secret-tok',
    MOCK_MODE: '1',
  });

  const baseClient = new MockCmuxClient();
  const agyScreen = '⠋ Thinking… (4s · esc to interrupt)';
  const customClient: typeof baseClient = Object.assign(Object.create(Object.getPrototypeOf(baseClient)), baseClient, {
    async getState() {
      return {
        revision: 'initial-rev',
        updatedAt: new Date().toISOString(),
        health: {
          cmuxReachable: true,
          mockMode: true,
          checkedAt: new Date().toISOString(),
        },
        workspaces: [
          {
            ref: 'workspace:1',
            windowRef: 'window:1',
            title: 'RWKV',
            selected: true,
            active: true,
            status: 'idle' as const,
            unreadCount: 0,
            sidebar: {
              available: true,
              ports: [],
              statuses: [],
              agents: [],
              logs: [],
            },
            surfaces: [
              { ref: 'surface:agy', title: 'agy -c', type: 'terminal' as const, selected: true, focused: true, workspaceRef: 'workspace:1' },
              { ref: 'surface:srv', title: 'npm run dev', type: 'terminal' as const, selected: false, focused: false, workspaceRef: 'workspace:1' },
              { ref: 'surface:dir', title: '.../RWKV/supabase/migrations', type: 'terminal' as const, selected: false, focused: false, workspaceRef: 'workspace:1' },
            ],
          },
        ],
        notifications: [],
      };
    },
    async readScreen(params: { surface?: string }) {
      const text = params.surface === 'surface:agy' ? agyScreen : '$ ';
      return {
        workspace: 'workspace:1',
        surface: params.surface ?? 'surface:agy',
        text,
        hash: params.surface === 'surface:agy' ? 'hash-agy' : 'hash-idle',
        truncated: false,
        capturedAt: new Date().toISOString(),
      };
    },
  });

  const bridge = createBridgeServer(config, customClient);
  const authHeader = { Authorization: 'Bearer activity-secret-tok' };

  // 1. State classifies roles and detects live busy agy surface -> workspace bubbles to 'working'
  const stateRes = await dispatch(bridge, '/api/state', { headers: authHeader });
  assert.equal(stateRes.status, 200);
  const state = JSON.parse(stateRes.body);
  assert.equal(state.workspaces[0].status, 'working');

  const surfaces = state.workspaces[0].surfaces;
  assert.equal(surfaces[0].role, 'agent');
  assert.equal(surfaces[0].activity, 'working');
  assert.equal(surfaces[1].role, 'server');
  assert.equal(surfaces[2].role, 'shell');
  assert.equal(state.caffeinate.active, false);

  // 2. Toggle caffeinate on and off via /api/caffeinate
  const caffOn = await dispatch(bridge, '/api/caffeinate', {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(caffOn.status, 200);
  assert.equal(JSON.parse(caffOn.body).active, true);

  const healthOn = await dispatch(bridge, '/api/health', { headers: authHeader });
  assert.equal(JSON.parse(healthOn.body).caffeinate.active, true);

  const caffOff = await dispatch(bridge, '/api/caffeinate', {
    method: 'POST',
    headers: { ...authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(caffOff.status, 200);
  assert.equal(JSON.parse(caffOff.body).active, false);
});

test('bridge auto-clears stale cmux Running status pills once all agent surfaces stay idle', async () => {
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    BRIDGE_TOKEN: 'stale-clear-tok',
    MOCK_MODE: '1',
  });

  const cleared: Array<{ workspace: string; key: string }> = [];
  const baseClient = new MockCmuxClient();
  const customClient: typeof baseClient = Object.assign(Object.create(Object.getPrototypeOf(baseClient)), baseClient, {
    async getState() {
      return {
        revision: 'stale-rev',
        timestamp: new Date().toISOString(),
        health: {
          cmuxReachable: true,
          socketMode: 'password',
        },
        workspaces: [
          {
            ref: 'workspace:stock',
            windowRef: 'window:1',
            title: 'Theory A - Stock Analyzer',
            selected: true,
            active: true,
            status: 'working' as const,
            unreadCount: 0,
            sidebar: {
              available: true,
              ports: [],
              progress: null,
              statuses: [{ key: 'antigravity', value: 'Running' }],
              agents: [],
              logs: [],
            },
            surfaces: [
              {
                ref: 'surface:agy-idle',
                title: 'agy -c',
                type: 'terminal' as const,
                selected: true,
                focused: true,
                workspaceRef: 'workspace:stock',
              },
            ],
          },
        ],
        notifications: [],
      };
    },
    async readScreen(params: { surface?: string }) {
      return {
        workspaceRef: 'workspace:stock',
        surfaceRef: params.surface ?? 'surface:agy-idle',
        text: '────\n>\n────\n ● Neon  auto /model   main · ━─── 15% · ◑ 30%·3d20h',
        lines: 4,
        truncated: false,
        fetchedAt: new Date().toISOString(),
        hash: 'idle-hash',
      };
    },
    async clearStatus(params: { workspace: string; key: string }) {
      cleared.push(params);
    },
  });

  const bridge = createBridgeServer(config, customClient, { staleStatusClearMs: 0 });
  const authHeader = { Authorization: 'Bearer stale-clear-tok' };

  const stateRes = await dispatch(bridge, '/api/state', { headers: authHeader });
  assert.equal(stateRes.status, 200);
  const state = JSON.parse(stateRes.body);
  assert.equal(state.workspaces[0].status, 'idle');

  // Allow microtask for fire-and-forget clearStatus to flush
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(cleared, [{ workspace: 'workspace:stock', key: 'antigravity' }]);
});

test('GET /api/fs/dirs lists and filters subdirectories safely with auth enforcement', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-fs-dirs-'));
  try {
    await fs.mkdir(path.join(tmpRoot, 'alpha-repo'));
    await fs.mkdir(path.join(tmpRoot, 'beta-service'));
    await fs.mkdir(path.join(tmpRoot, 'my-alpha-lib'));
    await fs.mkdir(path.join(tmpRoot, '.hidden-dir'));
    await fs.writeFile(path.join(tmpRoot, 'README.md'), 'not a dir');

    const config = loadConfig({
      HOST: '127.0.0.1',
      PORT: '0',
      BRIDGE_TOKEN: 'fs-dirs-tok',
      MOCK_MODE: '0',
    });
    const bridge = createBridgeServer(config, new MockCmuxClient());
    const authHeader = { Authorization: 'Bearer fs-dirs-tok' };

    // Unauthenticated request is rejected
    const unauth = await dispatch(bridge, `/api/fs/dirs?q=${encodeURIComponent(`${tmpRoot}/`)}`);
    assert.equal(unauth.status, 401);

    // Trailing slash lists non-hidden subdirectories only (excludes files & dotfiles)
    const browse = await dispatch(bridge, `/api/fs/dirs?q=${encodeURIComponent(`${tmpRoot}/`)}`, {
      headers: authHeader,
    });
    assert.equal(browse.status, 200);
    const browseData = JSON.parse(browse.body);
    assert.equal(browseData.ok, true);
    assert.equal(browseData.exists, true);
    const browseNames = browseData.entries.map((e: { name: string }) => e.name).sort();
    assert.deepEqual(browseNames, ['alpha-repo', 'beta-service', 'my-alpha-lib']);

    // Partial basename filters sibling folders (prefix match ranked ahead of substring match)
    const filtered = await dispatch(
      bridge,
      `/api/fs/dirs?q=${encodeURIComponent(path.join(tmpRoot, 'alpha'))}`,
      { headers: authHeader }
    );
    assert.equal(filtered.status, 200);
    const filteredData = JSON.parse(filtered.body);
    assert.equal(filteredData.exists, false);
    assert.deepEqual(
      filteredData.entries.map((e: { name: string }) => e.name),
      ['alpha-repo', 'my-alpha-lib']
    );

    // Explicit dot prefix reveals dotfiles
    const dotted = await dispatch(
      bridge,
      `/api/fs/dirs?q=${encodeURIComponent(path.join(tmpRoot, '.hid'))}`,
      { headers: authHeader }
    );
    assert.equal(dotted.status, 200);
    assert.deepEqual(
      JSON.parse(dotted.body).entries.map((e: { name: string }) => e.name),
      ['.hidden-dir']
    );

    // Non-existent parent directory returns empty entries cleanly without 500
    const missing = await dispatch(
      bridge,
      `/api/fs/dirs?q=${encodeURIComponent(path.join(tmpRoot, 'nope', 'sub'))}`,
      { headers: authHeader }
    );
    assert.equal(missing.status, 200);
    const missingData = JSON.parse(missing.body);
    assert.equal(missingData.exists, false);
    assert.deepEqual(missingData.entries, []);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('sessions persist across bridge restarts, invalidate on token rotation, and honor logout', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-session-persist-'));
  const sessionPath = path.join(tmpDir, 'sessions.json');
  try {
    const config1 = loadConfig({
      HOST: '127.0.0.1',
      PORT: '0',
      BRIDGE_TOKEN: 'stable-bridge-token-abc',
      MOCK_MODE: '1',
      SESSION_STATE_PATH: sessionPath,
    });
    const bridge1 = createBridgeServer(config1, new MockCmuxClient());

    const loginRes = await dispatch(bridge1, '/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:4380',
      },
      body: JSON.stringify({ token: 'stable-bridge-token-abc' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = String(loginRes.headers['set-cookie'] ?? '');
    assert.ok(setCookie.includes('cmux_bridge_session='));
    const cookieHeader = setCookie.split(';')[0];

    // Shutting down bridge1 must flush & keep persisted sessions on disk
    await bridge1.stop();

    // Persisted file must never contain the raw BRIDGE_TOKEN
    const persistedRaw = await fs.readFile(sessionPath, 'utf8');
    assert.equal(persistedRaw.includes('stable-bridge-token-abc'), false);

    // Bridge #2 with the same BRIDGE_TOKEN accepts the existing session cookie immediately
    const bridge2 = createBridgeServer(config1, new MockCmuxClient());
    const health2 = await dispatch(bridge2, '/api/health', {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(health2.status, 200);
    assert.equal(JSON.parse(health2.body).authenticated, true);

    const state2 = await dispatch(bridge2, '/api/state', {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(state2.status, 200);

    // Bridge #3 with a rotated BRIDGE_TOKEN automatically rejects old persisted sessions
    const rotatedConfig = loadConfig({
      HOST: '127.0.0.1',
      PORT: '0',
      BRIDGE_TOKEN: 'rotated-bridge-token-xyz',
      MOCK_MODE: '1',
      SESSION_STATE_PATH: sessionPath,
    });
    const bridge3 = createBridgeServer(rotatedConfig, new MockCmuxClient());
    const rotatedState = await dispatch(bridge3, '/api/state', {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(rotatedState.status, 401);
    assert.equal(JSON.parse(rotatedState.body).code, 'session_expired');
    await bridge3.stop();

    // Explicit logout on bridge2 removes the session from disk across future restarts
    const logoutRes = await dispatch(bridge2, '/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: 'http://127.0.0.1:4380',
      },
    });
    assert.equal(logoutRes.status, 200);
    await bridge2.stop();

    const bridge4 = createBridgeServer(config1, new MockCmuxClient());
    const afterLogout = await dispatch(bridge4, '/api/state', {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(afterLogout.status, 401);
    await bridge4.stop();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('working -> idle hysteresis prevents brief pauses and short blips from flapping Done · Needs Input', async () => {
  let wsStatus: 'working' | 'idle' = 'working';
  let screenText = '⠋ Thinking...';

  const fakeClient: import('../src/types.ts').CmuxClient = {
    async getHealth() {
      return { ok: true, mockMode: true, cmuxReachable: true, transport: 'mock' };
    },
    async getState() {
      return {
        revision: 'raw',
        timestamp: new Date().toISOString(),
        health: { ok: true, mockMode: true, cmuxReachable: true, transport: 'mock' },
        workspaces: [
          {
            ref: 'workspace:1',
            windowRef: 'window:1',
            title: 'alpha',
            selected: true,
            active: true,
            unreadCount: 0,
            status: wsStatus,
            sidebar: {
              available: true,
              ports: [],
              statuses: [],
              agents: [{ kind: 'agy', status: wsStatus, surfaceRef: 'surface:1' }],
              logs: [],
            },
            surfaces: [
              {
                ref: 'surface:1',
                title: 'agy',
                type: 'terminal',
                role: 'agent',
                activity: wsStatus,
                selected: true,
                focused: true,
                paneRef: 'pane:1',
                workspaceRef: 'workspace:1',
                windowRef: 'window:1',
              },
            ],
          },
        ],
        notifications: [],
      };
    },
    async readScreen({ surface }) {
      return {
        surfaceRef: surface,
        text: screenText,
        lines: screenText.split('\n').length,
        truncated: false,
        fetchedAt: new Date().toISOString(),
        hash: 'h1',
      };
    },
    async sendText() {},
    async sendKey() {},
    async selectWorkspace() {},
    async newWorkspace() {
      return { raw: 'workspace:2' };
    },
    async closeSurface() {},
    async markNotificationRead() {},
    async dismissNotification() {},
    startEventStream() {
      return () => {};
    },
  };

  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    BRIDGE_TOKEN: 'hysteresis-tok',
    MOCK_MODE: '1',
  });
  const bridge = createBridgeServer(config, fakeClient, {
    surfaceRecentChangeMs: 25,
    workingToIdleDwellMs: 80,
    minWorkingForDoneMs: 60,
  });
  const headers = { Authorization: 'Bearer hysteresis-tok' };

  // Seed initial working state
  const s0 = JSON.parse((await dispatch(bridge, '/api/state?force=1', { headers })).body);
  assert.equal(s0.workspaces[0].status, 'working');
  assert.equal(s0.workspaces[0].justFinished, false);

  // Brief idle dip (< 80ms) must hold status='working' and NOT flash justFinished=true
  wsStatus = 'idle';
  screenText = 'Finished step 1.\n>';
  await dispatch(bridge, '/api/state?force=1', { headers });
  await new Promise((r) => setTimeout(r, 35)); // past surfaceRecentChangeMs (25ms), inside dwell (80ms)
  const sDip = JSON.parse((await dispatch(bridge, '/api/state?force=1', { headers })).body);
  assert.equal(sDip.workspaces[0].status, 'working');
  assert.equal(sDip.workspaces[0].justFinished, false);

  // Agent resumes working before dwell completes -> stays smoothly in working
  wsStatus = 'working';
  screenText = '⠙ Running next tool...';
  const sResumed = JSON.parse((await dispatch(bridge, '/api/state?force=1', { headers })).body);
  assert.equal(sResumed.workspaces[0].status, 'working');
  assert.equal(sResumed.workspaces[0].justFinished, false);

  // Sustained idle (>= 80ms after recent-change expires) promotes cleanly to idle + justFinished=true
  wsStatus = 'idle';
  screenText = 'All done.\n>';
  await dispatch(bridge, '/api/state?force=1', { headers });
  await new Promise((r) => setTimeout(r, 35)); // let surfaceRecentChangeMs expire -> starts dwell timer
  const sPending = JSON.parse((await dispatch(bridge, '/api/state?force=1', { headers })).body);
  assert.equal(sPending.workspaces[0].status, 'working');
  assert.equal(sPending.workspaces[0].justFinished, false);

  await new Promise((r) => setTimeout(r, 95)); // dwell elapsed -> confirms idle
  const sDone = JSON.parse((await dispatch(bridge, '/api/state?force=1', { headers })).body);
  assert.equal(sDone.workspaces[0].status, 'idle');
  assert.equal(sDone.workspaces[0].justFinished, true);

  // Dismiss to standby, then trigger a tiny transient working blip (< minWorkingForDoneMs)
  await dispatch(bridge, '/api/notifications/read', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: 'workspace:1' }),
  });

  wsStatus = 'working';
  screenText = '⠋ Blip...';
  await dispatch(bridge, '/api/state?force=1', { headers });

  // Immediately goes idle after < 60ms of working -> settles to idle WITHOUT popping justFinished
  wsStatus = 'idle';
  screenText = 'Still idle.\n>';
  await dispatch(bridge, '/api/state?force=1', { headers });
  await new Promise((r) => setTimeout(r, 35)); // recent-change expires (still < 60ms since working started)
  await dispatch(bridge, '/api/state?force=1', { headers }); // starts dwell at ~35ms (< 60ms)
  await new Promise((r) => setTimeout(r, 95)); // dwell completes
  const sAfterBlip = JSON.parse((await dispatch(bridge, '/api/state?force=1', { headers })).body);
  assert.equal(sAfterBlip.workspaces[0].status, 'idle');
  assert.equal(sAfterBlip.workspaces[0].justFinished, false);

  await bridge.stop();
});

test('bridge version matches PWA UI_VERSION and service worker cache version', async () => {
  const [appJs, swJs, indexHtml] = await Promise.all([
    fs.readFile(path.resolve('public/app.js'), 'utf8'),
    fs.readFile(path.resolve('public/sw.js'), 'utf8'),
    fs.readFile(path.resolve('public/index.html'), 'utf8'),
  ]);

  assert.match(appJs, new RegExp(`const UI_VERSION = '${BRIDGE_VERSION}';`));
  assert.match(swJs, new RegExp(`const CACHE_NAME = 'cmux-remote-${BRIDGE_VERSION}';`));
  assert.ok(indexHtml.includes(`Relay ${BRIDGE_VERSION}`));
  assert.ok(indexHtml.includes(`/styles.css?v=${BRIDGE_VERSION}`));
  assert.ok(indexHtml.includes(`/app.js?v=${BRIDGE_VERSION}`));

  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    BRIDGE_TOKEN: 'ver-tok',
    MOCK_MODE: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());
  const indexRes = await dispatch(bridge, '/');
  assert.match(String(indexRes.headers['cache-control'] || ''), /no-store/);
  const swRes = await dispatch(bridge, '/sw.js');
  assert.match(String(swRes.headers['cache-control'] || ''), /no-store/);

  const health = JSON.parse((await dispatch(bridge, '/api/health')).body);
  assert.equal(health.bridgeVersion, BRIDGE_VERSION);

  const state = JSON.parse(
    (
      await dispatch(bridge, '/api/state', {
        headers: { Authorization: 'Bearer ver-tok' },
      })
    ).body
  );
  assert.equal(state.bridgeVersion, BRIDGE_VERSION);
  assert.equal(state.health.bridgeVersion, BRIDGE_VERSION);

  await bridge.stop();
});

test('SSE same-tab zombie eviction respects ownership, exposes heartbeatMs, and preserves MAX_SSE_CLIENTS', async () => {
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    MOCK_MODE: '1',
    TRUST_TAILSCALE_IDENTITY: '1',
    MAX_SSE_CLIENTS: '1',
    MAX_SSE_PER_IDENTITY: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  const aliceHeaders = { 'Tailscale-User-Login': 'alice@example.com' };
  const bobHeaders = { 'Tailscale-User-Login': 'bob@example.com' };

  // 1. Connect initial stream with tabId=tab-alpha and read ready frame
  const sse1 = createMockReqRes('/api/events?tabId=tab-alpha', { headers: aliceHeaders });
  let sse1Body = '';
  sse1.resStream.on('data', (chunk) => {
    sse1Body += chunk.toString('utf8');
  });
  await bridge.handleRequest(sse1.req, sse1.res);
  assert.equal(sse1.getStatus(), 200);
  const readyMatch1 = sse1Body.match(/event: ready\ndata: (.+)\n\n/);
  assert.ok(readyMatch1, 'expected initial ready SSE frame');
  const ready1 = JSON.parse(readyMatch1[1]);
  assert.equal(ready1.heartbeatMs, 15_000);
  assert.ok(typeof ready1.clientId === 'string' && ready1.clientId.length > 0);

  // 2. Different identity trying to hijack tabId or replace clientId must hit 429 and NOT evict Alice
  const hijackTab = await dispatch(bridge, '/api/events?tabId=tab-alpha', { headers: bobHeaders });
  assert.equal(hijackTab.status, 429);
  const hijackReplace = await dispatch(
    bridge,
    `/api/events?replace=${encodeURIComponent(ready1.clientId)}`,
    { headers: bobHeaders }
  );
  assert.equal(hijackReplace.status, 429);
  assert.equal(sse1.resStream.writableEnded, false);

  // 3. Same owner with a DIFFERENT tabId still hits MAX_SSE_CLIENTS=1 -> 429
  const otherTab = await dispatch(bridge, '/api/events?tabId=tab-beta', { headers: aliceHeaders });
  assert.equal(otherTab.status, 429);
  assert.equal(sse1.resStream.writableEnded, false);

  // 4. Same owner reconnecting with the SAME tabId evicts zombie sse1 and succeeds (200)
  const sse2 = createMockReqRes('/api/events?tabId=tab-alpha', { headers: aliceHeaders });
  let sse2Body = '';
  sse2.resStream.on('data', (chunk) => {
    sse2Body += chunk.toString('utf8');
  });
  await bridge.handleRequest(sse2.req, sse2.res);
  assert.equal(sse2.getStatus(), 200);
  assert.equal(sse1.resStream.writableEnded, true);
  const readyMatch2 = sse2Body.match(/event: ready\ndata: (.+)\n\n/);
  assert.ok(readyMatch2);
  const ready2 = JSON.parse(readyMatch2[1]);
  assert.notEqual(ready2.clientId, ready1.clientId);

  // 5. Same owner reconnecting via explicit replace=<prevClientId> evicts sse2 and succeeds (200)
  const sse3 = createMockReqRes(
    `/api/events?tabId=tab-gamma&replace=${encodeURIComponent(ready2.clientId)}`,
    { headers: aliceHeaders }
  );
  await bridge.handleRequest(sse3.req, sse3.res);
  assert.equal(sse3.getStatus(), 200);
  assert.equal(sse2.resStream.writableEnded, true);

  sse3.req.emit('close');
  sse3.resStream.end();
  await bridge.stop();
});

test('service worker serves cached CSS/JS for versioned ?v= URLs when offline, 502, or proxy returns wrong Content-Type', async () => {
  const swSource = await fs.readFile(path.resolve('public/sw.js'), 'utf8');

  function createSwHarness(
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>
  ) {
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const cacheStorage = new Map<string, Map<string, Response>>();
    let skippedWaiting = false;

    const getCache = (name: string) => {
      let bucket = cacheStorage.get(name);
      if (!bucket) {
        bucket = new Map();
        cacheStorage.set(name, bucket);
      }
      return {
        async put(key: string | Request, res: Response) {
          const k = typeof key === 'string' ? key : key.url;
          bucket!.set(k, res.clone());
        },
        async match(key: string | Request) {
          const k = typeof key === 'string' ? key : key.url;
          const found = bucket!.get(k);
          return found ? found.clone() : undefined;
        },
      };
    };

    const selfObj: Record<string, unknown> = {
      location: { origin: 'https://mac.example.ts.net' },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const arr = listeners.get(type) ?? [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      skipWaiting() {
        skippedWaiting = true;
        return Promise.resolve();
      },
      clients: {
        claim: () => Promise.resolve(),
        matchAll: () => Promise.resolve([]),
        openWindow: () => Promise.resolve(null),
      },
      registration: {
        showNotification: () => Promise.resolve(),
      },
    };

    const sandbox = {
      self: selfObj,
      caches: {
        open: async (name: string) => getCache(name),
        keys: async () => Array.from(cacheStorage.keys()),
        delete: async (name: string) => cacheStorage.delete(name),
      },
      fetch: fetchImpl,
      Request,
      Response,
      Headers,
      URL,
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      Date,
      Promise,
      Set,
      Map,
      Error,
    };

    vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' });

    return {
      cacheStorage,
      wasSkipWaitingCalled: () => skippedWaiting,
      async triggerInstall() {
        const waits: Promise<unknown>[] = [];
        for (const fn of listeners.get('install') ?? []) {
          fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
        }
        await Promise.all(waits);
      },
      async triggerFetch(urlPath: string, method = 'GET') {
        let responded = false;
        let responsePromise: Promise<Response> | null = null;
        const waits: Promise<unknown>[] = [];
        const fullUrl = new URL(urlPath, 'https://mac.example.ts.net').href;
        for (const fn of listeners.get('fetch') ?? []) {
          fn({
            request: { url: fullUrl, method },
            respondWith(p: Promise<Response>) {
              responded = true;
              responsePromise = Promise.resolve(p);
            },
            waitUntil(p: Promise<unknown>) {
              waits.push(p);
            },
          });
        }
        const res = responsePromise ? await responsePromise : null;
        await Promise.all(waits);
        return { responded, response: res };
      },
    };
  }

  // 1. Atomic core install: if styles.css fails during install, install MUST reject
  //    so a partial unstyled cache cannot replace a working SW.
  const brokenInstall = createSwHarness(async (url) => {
    const p = new URL(url).pathname;
    if (p === '/') return new Response('<html>v47</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (p === '/styles.css') return new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'text/plain' } });
    if (p === '/app.js') return new Response('console.log("ok")', { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8' } });
    return new Response('', { status: 404 });
  });
  await assert.rejects(() => brokenInstall.triggerInstall(), /Invalid core shell response/);
  assert.equal(brokenInstall.wasSkipWaitingCalled(), false);

  // 2. Healthy install caches core shell, then serves versioned ?v= CSS/JS when offline/502/captive-portal.
  let mode: 'online' | 'offline' | '502' | 'captive' = 'online';
  let networkFetchCount = 0;

  const sw = createSwHarness(async (url) => {
    networkFetchCount += 1;
    const p = new URL(url).pathname;
    if (mode === 'offline') {
      throw new TypeError('Failed to fetch');
    }
    if (mode === '502') {
      return new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (mode === 'captive') {
      // Captive portal / proxy returning 200 OK HTML for every URL
      return new Response('<html>Sign in to Wi-Fi</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (p === '/' || p === '/index.html') {
      return new Response(`<html><link href="/styles.css?v=${BRIDGE_VERSION}"></html>`, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (p === '/styles.css') {
      return new Response('.hidden { display: none !important; }', {
        status: 200,
        headers: { 'content-type': 'text/css; charset=utf-8' },
      });
    }
    if (p === '/app.js') {
      return new Response(`const UI_VERSION = '${BRIDGE_VERSION}';`, {
        status: 200,
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    if (p === '/manifest.webmanifest') {
      return new Response('{"name":"Relay"}', {
        status: 200,
        headers: { 'content-type': 'application/manifest+json' },
      });
    }
    if (p === '/icon.svg') {
      return new Response('<svg/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    }
    if (p.endsWith('.png')) {
      return new Response('png', { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response('not found', { status: 404 });
  });

  await sw.triggerInstall();
  assert.equal(sw.wasSkipWaitingCalled(), true);

  // /api/* and /sw.js must NOT be intercepted
  assert.equal((await sw.triggerFetch('/api/health')).responded, false);
  assert.equal((await sw.triggerFetch('/sw.js')).responded, false);

  // Offline / connecting: / falls back to cache, and versioned /styles.css?v=... & /app.js?v=...
  // MUST be intercepted and served immediately from cache without another network failure.
  mode = 'offline';
  const beforeOfflineFetches = networkFetchCount;
  const offlineRoot = await sw.triggerFetch('/');
  assert.equal(offlineRoot.responded, true);
  assert.equal(offlineRoot.response?.status, 200);
  assert.match(await offlineRoot.response!.text(), /styles\.css/);

  const fetchesAfterRoot = networkFetchCount;
  assert.equal(fetchesAfterRoot, beforeOfflineFetches + 1);

  const offlineCss = await sw.triggerFetch(`/styles.css?v=${BRIDGE_VERSION}`);
  assert.equal(offlineCss.responded, true);
  assert.equal(offlineCss.response?.status, 200);
  assert.match(await offlineCss.response!.text(), /\.hidden/);

  const offlineJs = await sw.triggerFetch(`/app.js?v=${BRIDGE_VERSION}`);
  assert.equal(offlineJs.responded, true);
  assert.equal(offlineJs.response?.status, 200);
  assert.match(await offlineJs.response!.text(), new RegExp(BRIDGE_VERSION));

  // Subresources fast-pathed from cache right after nav fallback (0 extra network calls)
  assert.equal(networkFetchCount, fetchesAfterRoot);

  // Deep-link navigation (push notification / cache-bust) also falls back cleanly to cached HTML
  const deepLink = await sw.triggerFetch('/?workspace=ws:1&surface=surf:1');
  assert.equal(deepLink.responded, true);
  assert.equal(deepLink.response?.status, 200);
  assert.match(await deepLink.response!.text(), /styles\.css/);

  // 502 Bad Gateway (e.g., Tailscale Serve up while Relay bridge is restarting) -> cached HTML + CSS + JS
  mode = '502';
  const gwRoot = await sw.triggerFetch('/');
  assert.equal(gwRoot.response?.status, 200);
  const gwCss = await sw.triggerFetch(`/styles.css?v=${BRIDGE_VERSION}`);
  assert.equal(gwCss.response?.status, 200);
  assert.match(await gwCss.response!.text(), /\.hidden/);

  // Online navigation clears fallback fast-path; then captive portal 200 HTML for CSS must be rejected
  mode = 'online';
  const onlineRoot = await sw.triggerFetch('/');
  assert.equal(onlineRoot.response?.status, 200);

  mode = 'captive';
  const captiveCss = await sw.triggerFetch(`/styles.css?v=${BRIDGE_VERSION}`);
  assert.equal(captiveCss.response?.status, 200);
  assert.equal(captiveCss.response?.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(await captiveCss.response!.text(), /\.hidden/);

  // Slow DERP link (>3s): returns cached shell at soft timeout WITHOUT aborting the
  // in-flight fetch, so the slow network response still finishes and refreshes the cache.
  const slowSwSource = swSource
    .replace('const SOFT_FALLBACK_TIMEOUT_MS = 3000;', 'const SOFT_FALLBACK_TIMEOUT_MS = 25;')
    .replace('const HARD_FETCH_TIMEOUT_MS = 15000;', 'const HARD_FETCH_TIMEOUT_MS = 500;');
  let slowAborted = false;
  let slowPhase: 'install' | 'slow' | 'offline' = 'install';
  const slowListeners = new Map<string, Array<(ev: unknown) => void>>();
  const slowBuckets = new Map<string, Map<string, Response>>();
  const openSlowCache = (name: string) => {
    let b = slowBuckets.get(name);
    if (!b) {
      b = new Map();
      slowBuckets.set(name, b);
    }
    return {
      async put(key: string | Request, res: Response) {
        b!.set(typeof key === 'string' ? key : key.url, res.clone());
      },
      async match(key: string | Request) {
        const found = b!.get(typeof key === 'string' ? key : key.url);
        return found ? found.clone() : undefined;
      },
    };
  };
  vm.runInNewContext(
    slowSwSource,
    {
      self: {
        location: { origin: 'https://mac.example.ts.net' },
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = slowListeners.get(type) ?? [];
          arr.push(fn);
          slowListeners.set(type, arr);
        },
        skipWaiting: () => Promise.resolve(),
        clients: { claim: () => Promise.resolve(), matchAll: () => Promise.resolve([]), openWindow: () => Promise.resolve(null) },
        registration: { showNotification: () => Promise.resolve() },
      },
      caches: {
        open: async (name: string) => openSlowCache(name),
        keys: async () => Array.from(slowBuckets.keys()),
        delete: async (name: string) => slowBuckets.delete(name),
      },
      fetch: async (url: string, init?: RequestInit) => {
        const p = new URL(url).pathname;
        if (slowPhase === 'offline') throw new TypeError('offline');
        if (slowPhase === 'slow') {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              slowAborted = true;
              reject(new Error('aborted'));
            };
            if (init?.signal?.aborted) return onAbort();
            init?.signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => {
              init?.signal?.removeEventListener('abort', onAbort);
              resolve();
            }, 80);
          });
          return new Response('<html>UPDATED-AFTER-SLOW-DERP</html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (p === '/') return new Response('<html>INITIAL-CACHED</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
        if (p === '/styles.css') return new Response('body{}', { status: 200, headers: { 'content-type': 'text/css; charset=utf-8' } });
        if (p === '/app.js') return new Response('console.log(1)', { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8' } });
        return new Response('', { status: 404 });
      },
      Request,
      Response,
      Headers,
      URL,
      URLSearchParams,
      AbortController,
      setTimeout,
      clearTimeout,
      Date,
      Promise,
      Set,
      Map,
      Error,
    },
    { filename: 'public/sw.js' }
  );

  // Install initial cache
  const installWaits: Promise<unknown>[] = [];
  for (const fn of slowListeners.get('install') ?? []) {
    fn({ waitUntil: (p: Promise<unknown>) => installWaits.push(p) });
  }
  await Promise.all(installWaits);

  // Slow fetch (>25ms soft timeout, <500ms hard timeout): returns cached immediately,
  // does NOT abort network, and finishes updating cache in background waitUntil.
  slowPhase = 'slow';
  let slowResPromise: Promise<Response> | null = null;
  const bgWaits: Promise<unknown>[] = [];
  for (const fn of slowListeners.get('fetch') ?? []) {
    fn({
      request: { url: 'https://mac.example.ts.net/', method: 'GET' },
      respondWith(p: Promise<Response>) {
        slowResPromise = Promise.resolve(p);
      },
      waitUntil(p: Promise<unknown>) {
        bgWaits.push(p);
      },
    });
  }
  const immediateRes = await slowResPromise!;
  assert.equal(await immediateRes.text(), '<html>INITIAL-CACHED</html>');
  await Promise.all(bgWaits);
  assert.equal(slowAborted, false, 'slow DERP request must NOT be aborted at soft fallback timeout');

  // Verify the background fetch refreshed the cache
  slowPhase = 'offline';
  let refreshedPromise: Promise<Response> | null = null;
  for (const fn of slowListeners.get('fetch') ?? []) {
    fn({
      request: { url: 'https://mac.example.ts.net/', method: 'GET' },
      respondWith(p: Promise<Response>) {
        refreshedPromise = Promise.resolve(p);
      },
      waitUntil() {},
    });
  }
  assert.equal(await (await refreshedPromise!).text(), '<html>UPDATED-AFTER-SLOW-DERP</html>');
});
