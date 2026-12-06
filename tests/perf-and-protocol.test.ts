import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import type http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';
import { canonicalActivityTail, hashActivityTail } from '../src/activity.ts';
import { CmuxSocketAuthError, CmuxSocketClient } from '../src/cmux-socket.ts';
import { RealCmuxClient, computeStateRevision, hashText } from '../src/cmux.ts';
import { loadConfig } from '../src/config.ts';
import { clearGitDiffCache, getGitDiff, getGitMetrics } from '../src/git.ts';
import { ConcurrencyLimiter, QueueTimeoutError } from '../src/limiter.ts';
import { MockCmuxClient } from '../src/mock-cmux.ts';
import { applyScreenDelta, computeScreenDelta } from '../src/screen-delta.ts';
import { createBridgeServer, type BridgeServer } from '../src/server.ts';
import type { CmuxEventFrame, ScreenDelta, ScreenSnapshot } from '../src/types.ts';

interface InMemoryResponse {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: string;
  bodyBuffer: Buffer;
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

  return { req, res, resStream, getStatus: () => statusCode, headers };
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
  const finished = new Promise<Buffer>((resolve) => {
    resStream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    resStream.on('end', () => resolve(Buffer.concat(chunks)));
  });
  await bridge.handleRequest(req, res);
  const bodyBuffer = await finished;
  return { status: getStatus(), headers, body: bodyBuffer.toString('utf8'), bodyBuffer };
}

function parseSseFrames(raw: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join('\n');
      try {
        frames.push({ event, data: JSON.parse(joined) });
      } catch {
        frames.push({ event, data: joined });
      }
    }
  }
  return frames;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('ConcurrencyLimiter reserves interactive lanes, prioritizes interactive waiters, and enforces queueTimeoutMs', async () => {
  const limiter = new ConcurrencyLimiter(4, { reservedInteractive: 1 });
  const order: string[] = [];
  const releaseBg: Array<() => void> = [];

  // Fill all 3 background slots (leaving 1 reserved for interactive)
  const bgPromises = [0, 1, 2].map((i) =>
    limiter.run(
      () =>
        new Promise<void>((resolve) => {
          order.push(`bg-start-${i}`);
          releaseBg.push(() => {
            order.push(`bg-end-${i}`);
            resolve();
          });
        }),
      { priority: 'background' }
    )
  );

  // Queue a 4th background task — must wait even though total active is 3/4
  let bg4Started = false;
  const bg4Promise = limiter.run(
    async () => {
      bg4Started = true;
      order.push('bg-start-3');
    },
    { priority: 'background' }
  );

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(bg4Started, false, '4th background task should wait for background lane');

  // Interactive task must run IMMEDIATELY in the reserved slot!
  let interactiveRan = false;
  await limiter.run(
    async () => {
      interactiveRan = true;
      order.push('interactive-immediate');
    },
    { priority: 'interactive' }
  );
  assert.equal(interactiveRan, true);
  assert.equal(bg4Started, false);

  // Queue timeout should reject cleanly with QueueTimeoutError
  await assert.rejects(
    limiter.run(async () => 'never', { priority: 'background', queueTimeoutMs: 25 }),
    QueueTimeoutError
  );

  for (const fn of releaseBg) fn();
  await Promise.all([...bgPromises, bg4Promise]);
  assert.equal(bg4Started, true);
});

test('computeScreenDelta & applyScreenDelta handle spinner edits, rolling scrollback shifts, and large-rewrite fallback', () => {
  const baseLines = Array.from({ length: 120 }, (_, i) => `line ${i}: build step output payload`);
  const baseSnap: ScreenSnapshot = {
    surfaceRef: 'surface:1',
    text: baseLines.join('\n'),
    lines: 200,
    truncated: false,
    fetchedAt: new Date().toISOString(),
    hash: hashText(baseLines.join('\n')),
  };

  // 1. Single-line spinner edit at bottom
  const nextSpinner = [...baseLines];
  nextSpinner[119] = '⠙ running tests...';
  const spinnerDelta = computeScreenDelta(baseLines, nextSpinner, {
    epoch: 'ep-1',
    baseRev: 1,
    rev: 2,
    snapshot: { ...baseSnap, text: nextSpinner.join('\n'), hash: hashText(nextSpinner.join('\n')) },
    selectionGen: 3,
  });
  assert.ok(spinnerDelta, 'expected compact delta for 1-line edit');
  assert.equal(spinnerDelta.dropHead, 0);
  assert.equal(spinnerDelta.start, 119);
  assert.equal(spinnerDelta.deleteCount, 1);
  assert.deepEqual(spinnerDelta.insertLines, ['⠙ running tests...']);
  assert.deepEqual(applyScreenDelta(baseLines, spinnerDelta), nextSpinner);
  assert.ok(
    Buffer.byteLength(JSON.stringify(spinnerDelta), 'utf8') <
      Buffer.byteLength(nextSpinner.join('\n'), 'utf8') * 0.25
  );

  // 2. Rolling scrollback shift (3 lines dropped from head, 3 appended at tail)
  const shifted = [...baseLines.slice(3), 'new line A', 'new line B', 'new line C'];
  const shiftDelta = computeScreenDelta(baseLines, shifted, {
    epoch: 'ep-1',
    baseRev: 2,
    rev: 3,
    snapshot: { ...baseSnap, text: shifted.join('\n'), hash: hashText(shifted.join('\n')) },
  });
  assert.ok(shiftDelta, 'expected compact delta for rolling scrollback');
  assert.equal(shiftDelta.dropHead, 3);
  assert.deepEqual(shiftDelta.insertLines, ['new line A', 'new line B', 'new line C']);
  assert.deepEqual(applyScreenDelta(baseLines, shiftDelta), shifted);

  // 3. Complete rewrite returns null (forces full snapshot fallback)
  const rewritten = Array.from({ length: 120 }, (_, i) => `completely different output #${i}`);
  const rewriteDelta = computeScreenDelta(baseLines, rewritten, {
    epoch: 'ep-1',
    baseRev: 3,
    rev: 4,
    snapshot: { ...baseSnap, text: rewritten.join('\n'), hash: hashText(rewritten.join('\n')) },
  });
  assert.equal(rewriteDelta, null);
});

test('canonicalActivityTail produces identical hash for 35-line probe and 200-line full capture with same tail', () => {
  const fullLines = Array.from({ length: 200 }, (_, i) => `log line ${i}`);
  fullLines.push('❯ ');
  const fullText = fullLines.join('\n');
  const probe35 = fullLines.slice(-35).join('\n');

  assert.equal(canonicalActivityTail(fullText), canonicalActivityTail(probe35));
  assert.equal(hashActivityTail(fullText), hashActivityTail(probe35));
});

test('bridge delivers targeted post-mutation burst on delayed echo without polling unwatched surfaces', async () => {
  const mock = new MockCmuxClient();
  const readCounts = new Map<string, number>();
  const origRead = mock.readScreen.bind(mock);
  const origSendText = mock.sendText.bind(mock);

  // Make sendText delay its terminal echo by 75ms (simulating a TUI/agent echoing after cmux returns)
  mock.readScreen = async (params) => {
    readCounts.set(params.surface, (readCounts.get(params.surface) ?? 0) + 1);
    return origRead(params);
  };
  mock.sendText = async (opts) => {
    setTimeout(() => {
      void origSendText(opts);
    }, 75);
  };

  const config = loadConfig({
    MOCK_MODE: '1',
    BRIDGE_TOKEN: 'burst-token',
    SCREEN_POLL_MS: '2500',
    SCREEN_IDLE_POLL_MS: '5000',
  });
  const bridge = createBridgeServer(config, mock);
  const auth = { authorization: 'Bearer burst-token' };

  try {
    // Open two SSE streams watching surface:1 and surface:3
    const sse1 = createMockReqRes('/api/events?workspace=workspace:1&surface=surface:1&brief=0&delta=1&events=0', {
      headers: auth,
    });
    const sse3 = createMockReqRes('/api/events?workspace=workspace:2&surface=surface:3&brief=0&delta=1&events=0', {
      headers: auth,
    });
    let stream1Raw = '';
    sse1.resStream.on('data', (c) => {
      stream1Raw += c.toString('utf8');
    });
    let stream3Raw = '';
    sse3.resStream.on('data', (c) => {
      stream3Raw += c.toString('utf8');
    });

    await bridge.handleRequest(sse1.req, sse1.res);
    await bridge.handleRequest(sse3.req, sse3.res);

    await waitFor(() => parseSseFrames(stream1Raw).some((f) => f.event === 'screen'));
    await waitFor(() => parseSseFrames(stream3Raw).some((f) => f.event === 'screen'));

    const s3ReadsBefore = readCounts.get('surface:3') ?? 0;
    const sendAt = Date.now();
    const sendRes = await dispatch(bridge, '/api/send', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: 'workspace:1', surface: 'surface:1', text: 'delayed echo probe' }),
    });
    assert.equal(sendRes.status, 200);

    // Delayed echo (75ms) should arrive via follow-up burst well under 500ms (not 2500ms!)
    await waitFor(() => stream1Raw.includes('delayed echo probe'), 700, 10);
    const echoLatencyMs = Date.now() - sendAt;
    assert.ok(echoLatencyMs < 700, `Expected delayed echo < 700ms, got ${echoLatencyMs}ms`);

    // Surface 3 must NOT have been polled because of surface 1's mutation!
    assert.equal(readCounts.get('surface:3'), s3ReadsBefore);

    sse1.req.emit('close');
    sse3.req.emit('close');
  } finally {
    await bridge.stop();
  }
});

test('persistent SSE supports /api/events/select, ownership isolation, screen_delta, brief=0, and backpressure reset', async () => {
  const mock = new MockCmuxClient();
  // Populate surface:1 with 100 lines so deltas are compact
  const initialLines = Array.from({ length: 100 }, (_, i) => `output line #${i}`);
  const origRead = mock.readScreen.bind(mock);
  let customText = initialLines.join('\n');
  mock.readScreen = async (params) => {
    if (params.surface === 'surface:1') {
      return {
        workspaceRef: params.workspace,
        surfaceRef: 'surface:1',
        text: customText,
        lines: params.lines ?? 200,
        truncated: false,
        fetchedAt: new Date().toISOString(),
        hash: hashText(customText),
      };
    }
    return origRead(params);
  };

  const config = loadConfig({
    MOCK_MODE: '1',
    BRIDGE_TOKEN: 'select-token',
    SCREEN_POLL_MS: '120',
  });
  const bridge = createBridgeServer(config, mock);
  const auth = { authorization: 'Bearer select-token' };

  try {
    // Login two distinct cookie sessions to verify ownership isolation on /api/events/select
    const loginA = await dispatch(bridge, '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'select-token' }),
    });
    const loginB = await dispatch(bridge, '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'select-token' }),
    });
    const cookieA = String(loginA.headers['set-cookie']).split(';')[0];
    const cookieB = String(loginB.headers['set-cookie']).split(';')[0];

    // Connect SSE on deck (no surface yet) with brief=0&delta=1&events=0
    const sse = createMockReqRes('/api/events?brief=0&delta=1&events=0', {
      headers: { cookie: cookieA },
    });
    let raw = '';
    sse.resStream.on('data', (c) => {
      raw += c.toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);

    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'ready'));
    const readyFrame = parseSseFrames(raw).find((f) => f.event === 'ready')!.data as {
      clientId: string;
      bridgeEpoch: string;
      delta: boolean;
    };
    assert.ok(readyFrame.clientId);
    assert.ok(readyFrame.bridgeEpoch);
    assert.equal(readyFrame.delta, true);

    // Other session B must be rejected (404) when attempting to steer session A's SSE stream
    const hijackRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { cookie: cookieB, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: readyFrame.clientId, workspace: 'workspace:1', surface: 'surface:1' }),
    });
    assert.equal(hijackRes.status, 404);

    // Session A selects surface:1 over the live SSE stream (no reconnect!)
    const selRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { cookie: cookieA, 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: readyFrame.clientId,
        workspace: 'workspace:1',
        surface: 'surface:1',
        lines: 200,
        selectionGen: 7,
      }),
    });
    assert.equal(selRes.status, 200);

    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'screen'));
    const initialScreen = parseSseFrames(raw).find((f) => f.event === 'screen')!.data as ScreenSnapshot;
    assert.equal(initialScreen.surfaceRef, 'surface:1');
    assert.equal(initialScreen.epoch, readyFrame.bridgeEpoch);
    assert.equal(initialScreen.selectionGen, 7);
    assert.equal(initialScreen.brief, undefined, 'brief=0 must skip brief computation');

    // Append 1 line -> next poll should send screen_delta (not full screen!)
    const nextLines = [...initialLines, 'streamed delta line 100'];
    customText = nextLines.join('\n');
    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'screen_delta'));
    const deltaFrame = parseSseFrames(raw).find((f) => f.event === 'screen_delta')!.data as ScreenDelta;
    assert.equal(deltaFrame.epoch, readyFrame.bridgeEpoch);
    assert.equal(deltaFrame.baseRev, initialScreen.rev);
    assert.deepEqual(applyScreenDelta(initialLines, deltaFrame), nextLines);

    // Simulate backpressure: force res.write() to return false once, verify coalesced drain delivers full `screen` reset
    const origWrite = sse.res.write.bind(sse.res);
    let blockNextWrite = true;
    (sse.res as unknown as { write: typeof sse.res.write }).write = ((chunk: unknown, ...rest: unknown[]) => {
      if (blockNextWrite) {
        blockNextWrite = false;
        origWrite(chunk as string);
        return false;
      }
      return origWrite(chunk as string, ...(rest as []));
    }) as typeof sse.res.write;

    // Trigger one write (enters draining state), then mutate screen again while draining
    customText = [...nextLines, 'line while entering drain'].join('\n');
    await waitFor(() => raw.includes('line while entering drain'));
    customText = [...nextLines, 'line while entering drain', 'line coalesced under backpressure'].join('\n');
    await new Promise((r) => setTimeout(r, 180));
    const screensBeforeDrain = parseSseFrames(raw).filter((f) => f.event === 'screen').length;
    sse.res.emit('drain');
    await waitFor(() => raw.includes('line coalesced under backpressure'));
    const screensAfterDrain = parseSseFrames(raw).filter((f) => f.event === 'screen').length;
    assert.ok(
      screensAfterDrain > screensBeforeDrain,
      'backpressure flush must coalesce to a full screen reset frame'
    );

    sse.req.emit('close');
  } finally {
    await bridge.stop();
  }
});

test('non-blocking SSE initial state returns immediately even while background agent probes are slow', async () => {
  const mock = new MockCmuxClient();
  const origRead = mock.readScreen.bind(mock);
  mock.readScreen = async (params) => {
    // Delay background agent probe reads by 220ms
    await new Promise((r) => setTimeout(r, 220));
    return origRead(params);
  };

  const config = loadConfig({ MOCK_MODE: '1', BRIDGE_TOKEN: 'fast-sse-token' });
  const bridge = createBridgeServer(config, mock);

  try {
    const t0 = Date.now();
    const sse = createMockReqRes('/api/events?brief=0&delta=1&events=0', {
      headers: { authorization: 'Bearer fast-sse-token' },
    });
    let raw = '';
    sse.resStream.on('data', (c) => {
      raw += c.toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);
    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'state'));
    const firstStateMs = Date.now() - t0;
    assert.ok(firstStateMs < 150, `Expected non-blocking SSE first state < 150ms, got ${firstStateMs}ms`);

    const firstState = parseSseFrames(raw).find((f) => f.event === 'state')!.data as {
      bridgeEpoch?: string;
      workspaces: Array<{ ref: string }>;
    };
    assert.ok(firstState.bridgeEpoch);
    assert.ok(firstState.workspaces.length >= 2);
    sse.req.emit('close');
  } finally {
    await bridge.stop();
  }
});

test('computeStateRevision includes staleSince semantics and ignores volatile health.observedAt', () => {
  const healthA = {
    ok: true,
    mockMode: false,
    cmuxReachable: true,
    observedAt: '2026-01-01T00:00:00.000Z',
  };
  const healthB = {
    ...healthA,
    observedAt: '2026-01-01T00:05:00.000Z',
  };
  const revA = computeStateRevision(healthA, [], [], { stale: false });
  const revB = computeStateRevision(healthB, [], [], { stale: false });
  const revStale = computeStateRevision(healthA, [], [], { stale: true });
  assert.equal(revA, revB, 'observedAt must not churn revision');
  assert.notEqual(revA, revStale, 'stale transition must change revision');
});

test('direct Unix socket client handles auth, bad_password denial (no CLI bypass), JSON-RPC reads, and events.stream', async () => {
  const sockDir = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const sockPath = path.join(sockDir, `cmux-sock-test-${process.pid}-${Date.now()}.sock`);
  const activeSockets = new Set<net.Socket>();
  let serverCalls = 0;

  const server = net.createServer((conn) => {
    activeSockets.add(conn);
    conn.once('close', () => activeSockets.delete(conn));
    let authed = false;
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;

        if (!authed && line.startsWith('auth ')) {
          const pw = line.slice(5);
          if (pw === 'secret-pass') {
            authed = true;
            conn.write('OK: Authenticated\n');
          } else {
            conn.write('ERROR: Invalid password\n');
          }
          continue;
        }

        if (!authed) {
          let reqId: string | undefined;
          try {
            reqId = (JSON.parse(line) as { id?: string }).id;
          } catch {
            // ignore
          }
          conn.write(
            `${JSON.stringify({
              id: reqId,
              ok: false,
              error: {
                code: 'auth_required',
                message: 'Authentication required. Send auth <password> first.',
              },
            })}\n`
          );
          continue;
        }

        const req = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
        serverCalls += 1;

        if (req.method === 'system.capabilities') {
          conn.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                methods: [
                  'system.ping',
                  'system.tree',
                  'notification.list',
                  'pane.list',
                  'surface.read_text',
                  'extension.sidebar.snapshot',
                  'events.stream',
                ],
              },
            })}\n`
          );
        } else if (req.method === 'system.ping') {
          conn.write(`${JSON.stringify({ id: req.id, ok: true, result: { pong: true, version: 'cmux-test 0.65.2' } })}\n`);
        } else if (req.method === 'system.tree') {
          assert.equal(req.params?.all_windows, true, 'system.tree must pass all_windows: true');
          conn.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                windows: [
                  {
                    ref: 'window:1',
                    workspaces: [
                      {
                        ref: 'workspace:1',
                        id: 'WS-UUID-1',
                        title: 'socket-ws',
                        selected: true,
                        panes: [
                          {
                            ref: 'pane:1',
                            surfaces: [
                              {
                                ref: 'surface:1',
                                id: 'SURF-UUID-1',
                                title: 'claude',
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
            })}\n`
          );
        } else if (req.method === 'notification.list') {
          conn.write(`${JSON.stringify({ id: req.id, ok: true, result: { notifications: [] } })}\n`);
        } else if (req.method === 'extension.sidebar.snapshot') {
          conn.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                workspaces: [
                  {
                    workspace_id: 'WS-UUID-1',
                    current_directory: '/tmp/socket-ws',
                    git_branches: [{ branch: 'main', dirty: true }],
                    listening_ports: [4380],
                    pull_request_urls: ['https://github.com/org/repo/pull/42'],
                    statuses: [],
                  },
                ],
              },
            })}\n`
          );
        } else if (req.method === 'pane.list') {
          conn.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                panes: [
                  {
                    ref: 'pane:1',
                    columns: 132,
                    rows: 42,
                    surface_refs: ['surface:1'],
                    surface_ids: ['SURF-UUID-1'],
                  },
                ],
              },
            })}\n`
          );
        } else if (req.method === 'surface.read_text') {
          if (req.params?.scrollback === false) {
            assert.equal(
              req.params.lines,
              undefined,
              'surface.read_text must omit lines when scrollback is false'
            );
          }
          const text = 'hello over direct unix socket\n❯ ';
          conn.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                text_base64: Buffer.from(text, 'utf8').toString('base64'),
                lines: 200,
              },
            })}\n`
          );
        } else if (req.method === 'events.stream') {
          conn.write(
            `${JSON.stringify({
              type: 'ack',
              boot_id: 'boot-1',
              latest_seq: 41,
              resume: { gap: false, latest_seq: 41 },
            })}\n`
          );
          setTimeout(() => {
            if (!conn.destroyed) {
              conn.write(
                `${JSON.stringify({
                  event: 'surface.output',
                  seq: 42,
                  boot_id: 'boot-1',
                  workspace_id: 'WS-UUID-1',
                  surface_id: 'SURF-UUID-1',
                })}\n`
              );
            }
          }, 25);
        } else {
          conn.write(`${JSON.stringify({ id: req.id, ok: false, error: { code: 'unknown_method', message: 'unsupported' } })}\n`);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(sockPath, resolve));

  try {
    // 1a. Missing password (auth_required) MUST fail with CmuxSocketAuthError and never fall back to CLI
    const noPwSock = new CmuxSocketClient({ socketPath: sockPath });
    await assert.rejects(noPwSock.callRead('system.ping'), CmuxSocketAuthError);
    noPwSock.dispose();

    const noPwClient = new RealCmuxClient(
      loadConfig({
        MOCK_MODE: '0',
        BRIDGE_TOKEN: 'tok',
        CMUX_BIN: '/nonexistent/cmux-should-not-be-invoked',
        CMUX_SOCKET_PATH: sockPath,
      })
    );
    const noPwHealth = await noPwClient.getHealth({ force: true });
    assert.equal(noPwHealth.cmuxReachable, false);
    assert.equal(noPwHealth.errorCode, 'bad_password');
    assert.equal(noPwClient.getMetrics().cliSpawns, 0, 'auth_required must never fall back to CLI');
    await noPwClient.dispose();

    // 1b. Bad password MUST fail with CmuxSocketAuthError and RealCmuxClient must NOT fall back to CLI
    const badSock = new CmuxSocketClient({ socketPath: sockPath, password: 'wrong-password' });
    await assert.rejects(badSock.callRead('system.ping'), CmuxSocketAuthError);
    badSock.dispose();

    const badClient = new RealCmuxClient(
      loadConfig({
        MOCK_MODE: '0',
        BRIDGE_TOKEN: 'tok',
        CMUX_BIN: '/nonexistent/cmux-should-not-be-invoked',
        CMUX_SOCKET_PATH: sockPath,
        CMUX_SOCKET_PASSWORD: 'wrong-password',
      })
    );
    const badHealth = await badClient.getHealth({ force: true });
    assert.equal(badHealth.cmuxReachable, false);
    assert.equal(badHealth.errorCode, 'bad_password');
    assert.equal(badClient.getMetrics().cliSpawns, 0, 'auth denial must never fall back to CLI');
    await badClient.dispose();

    // 2. Valid password uses direct socket for ping, state, bulk sidebar, readScreen, and events.stream with 0 CLI calls!
    const client = new RealCmuxClient(
      loadConfig({
        MOCK_MODE: '0',
        BRIDGE_TOKEN: 'tok',
        CMUX_BIN: '/nonexistent/cmux-should-not-be-invoked',
        CMUX_SOCKET_PATH: sockPath,
        CMUX_SOCKET_PASSWORD: 'secret-pass',
      })
    );
    const health = await client.getHealth({ force: true });
    assert.equal(health.cmuxReachable, true);
    assert.equal(health.transport, 'socket');

    const state = await client.getState({ force: true });
    assert.equal(state.workspaces.length, 1);
    assert.equal(state.workspaces[0].title, 'socket-ws');
    assert.equal(state.workspaces[0].sidebar.cwd, '/tmp/socket-ws');
    assert.equal(state.workspaces[0].sidebar.gitBranch, 'main');
    assert.deepEqual(state.workspaces[0].sidebar.ports, [4380]);

    const screen = await client.readScreen({ workspace: 'workspace:1', surface: 'surface:1', lines: 200 });
    assert.equal(screen.text, 'hello over direct unix socket\n❯ ');
    assert.equal(screen.paneWidth, 132);
    assert.equal(screen.paneHeight, 42);

    // Viewport-only probe (scrollback: false) must omit lines on the wire
    const probeScreen = await client.readScreen({
      workspace: 'workspace:1',
      surface: 'surface:1',
      lines: 35,
      scrollback: false,
    });
    assert.equal(probeScreen.text, 'hello over direct unix socket\n❯ ');

    const events: CmuxEventFrame[] = [];
    const stopEvents = client.startEventStream((ev) => events.push(ev));
    await waitFor(() => events.some((e) => e.name === 'surface.output'));
    const outputEv = events.find((e) => e.name === 'surface.output')!;
    assert.equal(outputEv.workspaceUuid, 'WS-UUID-1');
    assert.equal(outputEv.surfaceUuid, 'SURF-UUID-1');

    assert.equal(client.getMetrics().cliSpawns, 0, 'all read calls should stay on direct socket');
    assert.ok(serverCalls >= 5);

    stopEvents();
    await client.dispose();
  } finally {
    for (const sock of activeSockets) {
      sock.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(sockPath, { force: true });
  }
});

test('static asset serving returns precompressed br/gzip with Vary and ETag/304', async () => {
  const config = loadConfig({ MOCK_MODE: '1', BRIDGE_TOKEN: 'static-token' });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  try {
    const brRes = await dispatch(bridge, '/app.js', {
      headers: { 'accept-encoding': 'gzip, deflate, br' },
    });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers['content-encoding'], 'br');
    assert.equal(brRes.headers['vary'], 'Accept-Encoding');
    assert.ok(brRes.headers['etag']);
    const decompressedBr = zlib.brotliDecompressSync(brRes.bodyBuffer).toString('utf8');
    assert.ok(decompressedBr.includes('renderScreenDelta'));

    const gzRes = await dispatch(bridge, '/app.js', {
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    const decompressedGz = zlib.gunzipSync(gzRes.bodyBuffer).toString('utf8');
    assert.equal(decompressedGz, decompressedBr);

    // Conditional ETag -> 304 Not Modified
    const notModRes = await dispatch(bridge, '/app.js', {
      headers: {
        'accept-encoding': 'br',
        'if-none-match': String(brRes.headers['etag']),
      },
    });
    assert.equal(notModRes.status, 304);
    assert.equal(notModRes.bodyBuffer.length, 0);
  } finally {
    await bridge.stop();
  }
});

test('getGitDiff skips staged/unstaged diff spawns on clean repos, caches repeated reads, and refreshes on dirty edit', async () => {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cmux-git-perf-'));
  clearGitDiffCache();

  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'hello.txt'), 'line 1\n', 'utf8');
    execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

    const beforeClean = getGitMetrics();
    const clean1 = await getGitDiff(repoDir);
    const afterClean1 = getGitMetrics();
    assert.equal(clean1.isGitRepo, true);
    assert.equal(clean1.diffState, 'clean');
    assert.ok(
      afterClean1.spawns - beforeClean.spawns <= 3,
      `Expected <=3 git spawns on clean repo, got ${afterClean1.spawns - beforeClean.spawns}`
    );

    // Immediate second call should hit bounded cache with 0 spawns
    const clean2 = await getGitDiff(repoDir);
    const afterClean2 = getGitMetrics();
    assert.equal(clean2.diffState, 'clean');
    assert.equal(afterClean2.spawns, afterClean1.spawns);
    assert.ok(afterClean2.cacheHits > afterClean1.cacheHits);

    // Modify tracked file and request fresh diff -> dirty diff returned
    await fs.writeFile(path.join(repoDir, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
    const dirty = await getGitDiff(repoDir, { fresh: true });
    assert.equal(dirty.diffState, 'dirty');
    assert.ok(dirty.diff.includes('+line 2'));

    // Repo-local executable filter must still fail closed!
    execFileSync('git', ['config', 'filter.evil.clean', 'echo pwned'], { cwd: repoDir });
    const blocked = await getGitDiff(repoDir, { fresh: true });
    assert.equal(blocked.diffState, 'error');
    assert.ok(blocked.error?.includes('executable clean/process filters'));
  } finally {
    clearGitDiffCache();
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('stale /api/events/select generation is ignored, one-shot /api/screen leaks 0 watchers, and backpressure error recovery stays ordered', async () => {
  const mock = new MockCmuxClient();
  let screenMode: 'ok1' | 'fail' | 'ok2' = 'ok1';
  const origRead = mock.readScreen.bind(mock);
  mock.readScreen = async (params) => {
    if (params.surface === 'surface:1') {
      if (screenMode === 'fail') {
        throw new Error('transient cmux read error');
      }
      const text = screenMode === 'ok1' ? 'first ok screen' : 'recovered ok screen';
      return {
        workspaceRef: params.workspace,
        surfaceRef: 'surface:1',
        text,
        lines: params.lines ?? 200,
        truncated: false,
        fetchedAt: new Date().toISOString(),
        hash: hashText(text),
      };
    }
    return origRead(params);
  };

  const config = loadConfig({
    MOCK_MODE: '1',
    BRIDGE_TOKEN: 'reg-token',
    SCREEN_POLL_MS: '80',
    SCREEN_IDLE_POLL_MS: '80',
  });
  const bridge = createBridgeServer(config, mock);
  const auth = { authorization: 'Bearer reg-token' };

  try {
    // 1. One-shot GET /api/screen with no SSE subscribers must clean up screenWatchers to 0
    const oneShot = await dispatch(bridge, '/api/screen?workspace=workspace:1&surface=surface:1&lines=200', {
      headers: auth,
    });
    assert.equal(oneShot.status, 200);
    assert.equal(bridge.getMetrics().screenWatchers, 0, 'one-shot /api/screen must not leak watchers');

    // 2. Connect SSE and select gen 8, then send stale out-of-order gen 7 -> ignored!
    const sse = createMockReqRes('/api/events?brief=0&delta=1&events=0', { headers: auth });
    let raw = '';
    sse.resStream.on('data', (c) => {
      raw += c.toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);
    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'ready'));
    const ready = parseSseFrames(raw).find((f) => f.event === 'ready')!.data as { clientId: string };

    const sel8 = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: ready.clientId,
        workspace: 'workspace:1',
        surface: 'surface:1',
        lines: 200,
        selectionGen: 8,
      }),
    });
    assert.equal(sel8.status, 200);
    await waitFor(() => raw.includes('first ok screen'));

    const stale7 = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: ready.clientId,
        workspace: 'workspace:2',
        surface: 'surface:3',
        lines: 200,
        selectionGen: 7,
      }),
    });
    assert.equal(stale7.status, 200);
    const staleBody = JSON.parse(stale7.body) as { ignored?: boolean; selectionGen: number };
    assert.equal(staleBody.ignored, true, 'stale selectionGen < current must be ignored');
    assert.equal(staleBody.selectionGen, 8);

    // 3. Backpressure ordering: enter draining, suffer screen_error, then recover to ok2 -> drain emits ok2 screen, NOT stale screen_error!
    const origWrite = sse.res.write.bind(sse.res);
    let blockNext = true;
    (sse.res as unknown as { write: typeof sse.res.write }).write = ((chunk: unknown, ...rest: unknown[]) => {
      if (blockNext) {
        blockNext = false;
        origWrite(chunk as string);
        return false;
      }
      return origWrite(chunk as string, ...(rest as []));
    }) as typeof sse.res.write;

    // Trigger write to enter draining (via screen_error on first poll)
    screenMode = 'fail';
    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'screen_error'));

    // Now draining=true; keep failing once more to populate pendingScreen error, then recover to ok2
    await new Promise((r) => setTimeout(r, 110));
    screenMode = 'ok2';
    await new Promise((r) => setTimeout(r, 130));

    const errorsBeforeDrain = parseSseFrames(raw).filter((f) => f.event === 'screen_error').length;
    sse.res.emit('drain');
    await waitFor(() => raw.includes('recovered ok screen'));
    const framesAfterDrain = parseSseFrames(raw);
    const errorsAfterDrain = framesAfterDrain.filter((f) => f.event === 'screen_error').length;
    assert.equal(
      errorsAfterDrain,
      errorsBeforeDrain,
      'stale queued screen_error must be superseded by recovery screen during backpressure'
    );
    assert.equal(
      framesAfterDrain[framesAfterDrain.length - 1].event,
      'screen',
      'last frame after recovery drain must be the healthy screen'
    );

    sse.req.emit('close');
  } finally {
    await bridge.stop();
  }
});

test('direct loopback management Bearer works on /api/health and /api/caffeinate with ALLOWED_TAILSCALE_USERS while proxied/wrong-user requests remain 403', async () => {
  const config = loadConfig({
    MOCK_MODE: '1',
    BRIDGE_TOKEN: 'mgmt-token',
    ALLOWED_TAILSCALE_USERS: 'alice@example.com',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  try {
    // Direct loopback Bearer (like Relay.app) succeeds on /api/health and /api/caffeinate
    const healthRes = await dispatch(bridge, '/api/health', {
      headers: { authorization: 'Bearer mgmt-token' },
    });
    assert.equal(healthRes.status, 200);
    const healthBody = JSON.parse(healthRes.body) as { authenticated: boolean; health?: { cmuxReachable: boolean } };
    assert.equal(healthBody.authenticated, true);
    assert.equal(healthBody.health?.cmuxReachable, true);

    const caffRes = await dispatch(bridge, '/api/caffeinate', {
      headers: { authorization: 'Bearer mgmt-token' },
    });
    assert.equal(caffRes.status, 200);

    // Direct loopback Bearer WITHOUT Tailscale header must STILL be blocked on /api/state
    const stateRes = await dispatch(bridge, '/api/state', {
      headers: { authorization: 'Bearer mgmt-token' },
    });
    assert.equal(stateRes.status, 403);

    // Proxied request (with x-forwarded-for or wrong Tailscale-User-Login) must STILL get 403 on /api/caffeinate
    const proxiedCaff = await dispatch(bridge, '/api/caffeinate', {
      headers: {
        authorization: 'Bearer mgmt-token',
        'x-forwarded-for': '100.64.0.9',
      },
    });
    assert.equal(proxiedCaff.status, 403);

    const wrongUserCaff = await dispatch(bridge, '/api/caffeinate', {
      headers: {
        authorization: 'Bearer mgmt-token',
        'tailscale-user-login': 'mallory@example.com',
      },
    });
    assert.equal(wrongUserCaff.status, 403);
  } finally {
    await bridge.stop();
  }
});

test('POST /api/events/select returns initial screen inline (bypassing stalled SSE) and surfaces screenError inline on rate limit', async () => {
  const mock = new MockCmuxClient();
  let failMode = false;
  const origRead = mock.readScreen.bind(mock);
  mock.readScreen = async (params) => {
    if (failMode) {
      throw new Error('cmux rate limit exceeded');
    }
    if (params.surface === 'surface:1') {
      const text = 'agy ready > ';
      return {
        workspaceRef: params.workspace,
        surfaceRef: 'surface:1',
        text,
        lines: params.lines ?? 200,
        truncated: false,
        fetchedAt: new Date().toISOString(),
        hash: hashText(text),
      };
    }
    return origRead(params);
  };

  const config = loadConfig({
    MOCK_MODE: '1',
    BRIDGE_TOKEN: 'inline-select-token',
    SCREEN_POLL_MS: '500',
  });
  const bridge = createBridgeServer(config, mock);
  const auth = { authorization: 'Bearer inline-select-token' };

  try {
    const sse = createMockReqRes('/api/events?brief=0&delta=1&events=0', { headers: auth });
    let raw = '';
    sse.resStream.on('data', (c) => {
      raw += c.toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);
    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'ready'));
    const ready = parseSseFrames(raw).find((f) => f.event === 'ready')!.data as {
      clientId: string;
      bridgeEpoch: string;
    };

    const selRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: ready.clientId,
        workspace: 'workspace:1',
        surface: 'surface:1',
        lines: 200,
        selectionGen: 3,
      }),
    });
    assert.equal(selRes.status, 200);
    const selBody = JSON.parse(selRes.body) as {
      ok: boolean;
      bridgeEpoch: string;
      selectionGen: number;
      screen?: ScreenSnapshot;
    };
    assert.equal(selBody.ok, true);
    assert.equal(selBody.selectionGen, 3);
    assert.ok(selBody.screen, 'Expected initial screen snapshot inline in POST /api/events/select response');
    assert.equal(selBody.screen.surfaceRef, 'surface:1');
    assert.equal(selBody.screen.text, 'agy ready > ');
    assert.equal(selBody.screen.selectionGen, 3);
    assert.equal(selBody.screen.epoch, ready.bridgeEpoch);

    // Matching SSE frame is still emitted for live streams
    await waitFor(() => parseSseFrames(raw).some((f) => f.event === 'screen'));
    const sseScreen = parseSseFrames(raw).find((f) => f.event === 'screen')!.data as ScreenSnapshot;
    assert.equal(sseScreen.rev, selBody.screen.rev);

    // When cmux rate-limits, POST /api/events/select still returns 200 with inline screenError
    failMode = true;
    const errRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: ready.clientId,
        workspace: 'workspace:2',
        surface: 'surface:3',
        lines: 200,
        selectionGen: 4,
      }),
    });
    assert.equal(errRes.status, 200);
    const errBody = JSON.parse(errRes.body) as { ok: boolean; screenError?: string; screen?: ScreenSnapshot };
    assert.equal(errBody.ok, true);
    assert.equal(errBody.screen, undefined);
    assert.match(errBody.screenError ?? '', /rate limit/i);

    sse.req.emit('close');
  } finally {
    await bridge.stop();
  }
});
