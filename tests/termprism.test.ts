import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { MockCmuxClient } from '../src/mock-cmux.ts';
import { createBridgeServer, type BridgeServer } from '../src/server.ts';
import { TermPrismManager, normalizePaneWidth } from '../src/termprism.ts';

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
      remoteAddress: '127.0.0.1',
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
  } = {}
): Promise<InMemoryResponse> {
  const { req, res, resStream, getStatus, headers } = createMockReqRes(reqPath, options);
  const chunks: Buffer[] = [];
  resStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  const done = new Promise<void>((resolve) => {
    resStream.on('end', () => resolve());
    resStream.on('close', () => resolve());
  });
  await bridge.handleRequest(req, res);
  await done;
  return {
    status: getStatus(),
    headers,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

function parseSseFrames(raw: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = [];
  for (const chunk of raw.split('\n\n')) {
    const lines = chunk.split('\n').filter((l) => l && !l.startsWith(':'));
    if (lines.length === 0) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      try {
        frames.push({ event, data: JSON.parse(dataLines.join('\n')) });
      } catch {
        frames.push({ event, data: dataLines.join('\n') });
      }
    }
  }
  return frames;
}

test('TermPrismManager reports unavailable cleanly when TERMPRISM_DIR is empty', async () => {
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cmux-tp-empty-'));
  const config = loadConfig({
    MOCK_MODE: '1',
    ALLOW_INSECURE_OPEN: '1',
    TERMPRISM_DIR: emptyDir,
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  try {
    const statusRes = await dispatch(bridge, '/api/termprism/status');
    assert.equal(statusRes.status, 200);
    const status = JSON.parse(statusRes.body);
    assert.equal(status.ok, true);
    assert.equal(status.available, false);
    assert.equal(status.loaded, false);
    assert.equal(status.model, 'v4-tiny');

    const badRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ surface: 'surface:1' }),
    });
    assert.equal(badRes.status, 400);

    const unavailRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ surface: 'surface:1', text: 'hello world' }),
    });
    assert.equal(unavailRes.status, 503);
    const unavailBody = JSON.parse(unavailRes.body);
    assert.equal(unavailBody.code, 'termprism_unavailable');
  } finally {
    await bridge.stop();
    await fs.rm(emptyDir, { recursive: true, force: true });
  }
});

test('TermPrismManager runs real local ONNX inference, incremental caching, and SSE prism streaming', async (t) => {
  const probe = new TermPrismManager();
  if (!probe.getStatus().available) {
    t.skip('TermPrism binary assets not installed locally');
    return;
  }

  const sample = [
    '> Check test results and explain the auth diff',
    '○ Thought for 2s',
    '● Ran npm test -- tests/auth.test.ts',
    '✓ 12 passed in 0.42s',
    'diff --git a/src/auth.ts b/src/auth.ts',
    '@@ -10,2 +10,3 @@',
    '-  return rawToken;',
    '+  return crypto.createHash("sha256").update(rawToken).digest("hex");',
    '12:04:01 GET /api/health 200 4ms',
    '12:04:02 GET /api/health 200 5ms',
    '12:04:03 GET /api/health 200 3ms',
    'All checks passed cleanly and the session token is now hashed before storage.',
  ].join('\n');

  const config = loadConfig({
    MOCK_MODE: '1',
    ALLOW_INSECURE_OPEN: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient(), { termprism: probe });

  try {
    // 1. Direct parse via HTTP endpoint
    const parseRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ surface: 'surface:test-1', text: sample }),
    });
    assert.equal(parseRes.status, 200);
    const parsed = JSON.parse(parseRes.body);
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.blocks) && parsed.blocks.length >= 3);
    assert.equal(parsed.stats.model, 'v4-tiny');
    assert.equal(parsed.stats.cacheHit, false);

    // 2. Second identical parse hits result cache immediately
    const cachedRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ surface: 'surface:test-1', text: sample }),
    });
    assert.equal(cachedRes.status, 200);
    const cachedParsed = JSON.parse(cachedRes.body);
    assert.equal(cachedParsed.stats.cacheHit, true);
    assert.equal(cachedParsed.blocks.length, parsed.blocks.length);

    // 3. SSE stream with prism=1 emits ready (with termprism status) and event: prism
    const sse = createMockReqRes('/api/events?workspace=workspace:1&surface=surface:1&brief=0&delta=1&events=0&prism=1');
    let sseBuf = '';
    sse.resStream.on('data', (chunk) => {
      sseBuf += Buffer.from(chunk).toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);

    // Wait up to 3s for async ONNX inference to push event: prism
    const deadline = Date.now() + 3000;
    let frames = parseSseFrames(sseBuf);
    while (Date.now() < deadline && !frames.some((f) => f.event === 'prism')) {
      await new Promise((r) => setTimeout(r, 30));
      frames = parseSseFrames(sseBuf);
    }

    const readyFrame = frames.find((f) => f.event === 'ready');
    assert.ok(readyFrame, 'Expected ready SSE frame');
    const readyData = readyFrame.data as { clientId: string; prism: boolean; termprism?: { available: boolean } };
    assert.equal(readyData.prism, true);
    assert.equal(readyData.termprism?.available, true);

    const prismFrame = frames.find((f) => f.event === 'prism');
    assert.ok(prismFrame, 'Expected prism SSE frame');
    const prismData = prismFrame.data as { surfaceRef: string; blocks: unknown[]; stats: { model: string } };
    assert.equal(prismData.surfaceRef, 'surface:1');
    assert.ok(Array.isArray(prismData.blocks) && prismData.blocks.length > 0);
    assert.equal(prismData.stats.model, 'v4-tiny');

    // 4. Toggle prism off then back on via POST /api/events/select fast path
    const offRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: readyData.clientId,
        workspace: 'workspace:1',
        surface: 'surface:1',
        lines: 200,
        prism: false,
        selectionGen: 0,
      }),
    });
    assert.equal(offRes.status, 200);
    assert.equal(JSON.parse(offRes.body).prism, false);

    const countBefore = parseSseFrames(sseBuf).filter((f) => f.event === 'prism').length;
    const onRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: readyData.clientId,
        workspace: 'workspace:1',
        surface: 'surface:1',
        lines: 200,
        prism: true,
        selectionGen: 0,
      }),
    });
    assert.equal(onRes.status, 200);
    assert.equal(JSON.parse(onRes.body).prism, true);

    const onDeadline = Date.now() + 2000;
    while (
      Date.now() < onDeadline &&
      parseSseFrames(sseBuf).filter((f) => f.event === 'prism').length <= countBefore
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      parseSseFrames(sseBuf).filter((f) => f.event === 'prism').length > countBefore,
      'Expected re-enabling prism via /api/events/select to push prism frame from cached snapshot'
    );

    sse.req.destroy();
  } finally {
    await bridge.stop();
  }
});

test('normalizePaneWidth validates and bounds terminal column counts', () => {
  assert.equal(normalizePaneWidth(120), 120);
  assert.equal(normalizePaneWidth(118.4), 118);
  assert.equal(normalizePaneWidth(20), 20);
  assert.equal(normalizePaneWidth(500), 500);
  assert.equal(normalizePaneWidth(19), null);
  assert.equal(normalizePaneWidth(501), null);
  assert.equal(normalizePaneWidth(NaN), null);
  assert.equal(normalizePaneWidth(null), null);
  assert.equal(normalizePaneWidth('120'), null);
});

test('TermPrism propagates paneWidth, strips composer rails at wide widths, and re-parses SSE on pane.resized', async (t) => {
  const probe = new TermPrismManager();
  if (!probe.getStatus().available) {
    t.skip('TermPrism binary assets not installed locally');
    return;
  }

  const rule160 = '─'.repeat(160);
  const composerTranscript = [
    'All checks passed cleanly and the session token is now hashed before storage.',
    rule160,
    '> ',
    rule160,
    'gpt-5.4 high · 42% left · ~/cmux',
  ].join('\n');

  const mockClient = new MockCmuxClient();
  mockClient.setScreenText('surface:1', composerTranscript);

  const config = loadConfig({
    MOCK_MODE: '1',
    ALLOW_INSECURE_OPEN: '1',
  });
  const bridge = createBridgeServer(config, mockClient, { termprism: probe });

  try {
    // 1. Direct parse with explicit paneWidth: 160 strips composer rails and keeps @prompt
    const res160 = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:composer-1',
        text: composerTranscript,
        paneWidth: 160,
      }),
    });
    assert.equal(res160.status, 200);
    const parsed160 = JSON.parse(res160.body) as {
      ok: boolean;
      blocks: Array<{ role: string; text: string }>;
      stats: { paneWidth: number | null; cacheHit: boolean };
    };
    assert.equal(parsed160.ok, true);
    assert.equal(parsed160.stats.paneWidth, 160);
    assert.equal(parsed160.stats.cacheHit, false);

    const visibleBlocks = parsed160.blocks.filter((b) => b.role !== 'chrome' && b.role !== 'blank');
    assert.equal(
      visibleBlocks.some((b) => b.text.includes('────────')),
      false,
      'Expected 160-col composer rails to be stripped as chrome'
    );
    assert.ok(
      visibleBlocks.some((b) => b.role === 'prompt' && b.text.trim() === '>'),
      'Expected composer prompt block to be preserved'
    );

    // 2. Changing paneWidth busts result cache and updates stream geometry
    const res80 = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:composer-1',
        text: composerTranscript,
        paneWidth: 80,
      }),
    });
    assert.equal(res80.status, 200);
    const parsed80 = JSON.parse(res80.body) as {
      stats: { paneWidth: number | null; cacheHit: boolean };
    };
    assert.equal(parsed80.stats.paneWidth, 80);
    assert.equal(parsed80.stats.cacheHit, false);

    // 3. Live SSE delivers initial paneWidth (120 from MockCmuxClient) and re-emits prism on pane.resized
    const sse = createMockReqRes('/api/events?workspace=workspace:1&surface=surface:1&brief=0&delta=1&events=0&prism=1');
    let sseBuf = '';
    sse.resStream.on('data', (chunk) => {
      sseBuf += Buffer.from(chunk).toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);

    const deadline1 = Date.now() + 3000;
    while (
      Date.now() < deadline1 &&
      !parseSseFrames(sseBuf).some((f) => f.event === 'prism')
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const firstPrismFrames = parseSseFrames(sseBuf).filter((f) => f.event === 'prism');
    assert.ok(firstPrismFrames.length >= 1, 'Expected initial prism SSE frame');
    const firstPrismData = firstPrismFrames[firstPrismFrames.length - 1].data as {
      paneWidth?: number | null;
      stats?: { paneWidth?: number | null };
    };
    assert.equal(firstPrismData.paneWidth, 120);
    assert.equal(firstPrismData.stats?.paneWidth, 120);

    // Resize surface:1 to 160x48 without changing screen text
    const countBeforeResize = firstPrismFrames.length;
    mockClient.resizeSurface('surface:1', 160, 48);

    const deadline2 = Date.now() + 3000;
    while (
      Date.now() < deadline2 &&
      parseSseFrames(sseBuf).filter((f) => f.event === 'prism').length <= countBeforeResize
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const afterResizeFrames = parseSseFrames(sseBuf).filter((f) => f.event === 'prism');
    assert.ok(
      afterResizeFrames.length > countBeforeResize,
      'Expected pane.resized event to trigger a fresh prism SSE frame even with identical screen text'
    );
    const resizedData = afterResizeFrames[afterResizeFrames.length - 1].data as {
      paneWidth?: number | null;
      blocks: Array<{ role: string; text: string }>;
      stats?: { paneWidth?: number | null };
    };
    assert.equal(resizedData.paneWidth, 160);
    assert.equal(resizedData.stats?.paneWidth, 160);
    assert.equal(
      resizedData.blocks
        .filter((b) => b.role !== 'chrome' && b.role !== 'blank')
        .some((b) => b.text.includes('────────')),
      false,
      'Expected resized 160-col SSE prism output to strip composer rails'
    );

    // 4. v4-tiny emits clean sibling @prose list blocks and preserves rules inside fenced code blocks
    const listAndFenceSample = [
      'Here is the summary:',
      '1. Runtime sync: Pulled canonical runtime with diff/fence preservation.',
      '2. Model upgrade: Switched default ONNX weights to v4-tiny.',
      '• Lead-in alpha: Verified sibling bullet boundaries.',
      '• Lead-in beta: Verified zero false widgets.',
      '```text',
      '────────────────────────────────────────',
      'keep inside fence',
      '```',
    ].join('\n');

    const v4Res = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v4-lists',
        text: listAndFenceSample,
        paneWidth: 100,
      }),
    });
    assert.equal(v4Res.status, 200);
    const v4Parsed = JSON.parse(v4Res.body) as {
      ok: boolean;
      blocks: Array<{ role: string; text: string }>;
      stats: { model: string };
    };
    assert.equal(v4Parsed.stats.model, 'v4-tiny');
    const proseBlocks = v4Parsed.blocks.filter((b) => b.role === 'prose');
    assert.ok(
      proseBlocks.some((b) => b.text.includes('1. Runtime sync:')) &&
        proseBlocks.some((b) => b.text.includes('2. Model upgrade:')),
      'Expected numbered list items to emit as @prose blocks'
    );
    assert.ok(
      proseBlocks.some((b) => b.text.includes('Lead-in alpha:')) &&
        proseBlocks.some((b) => b.text.includes('Lead-in beta:')),
      'Expected bullet list items to emit as @prose blocks'
    );
    assert.ok(
      v4Parsed.blocks.some(
        (b) => b.role === 'code_diff' && b.text.includes('────────────────────────────────────────')
      ),
      'Expected horizontal rule inside fenced code block to stay preserved as code_diff'
    );

    // 5. Nested list indentation is emitted on TermPrism blocks so the UI preserves hierarchy
    const nestedListSample = [
      '  1. TermPrism project',
      '      • Root Directory: TermPrismMarketing',
      '      • Framework Preset: Other (static files)',
      '  2. InkMorph project',
      '      • Root Directory: apps/inkmorph-marketing',
    ].join('\n');

    const indentRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v4-nested-indent',
        text: nestedListSample,
        paneWidth: 100,
      }),
    });
    assert.equal(indentRes.status, 200);
    const indentParsed = JSON.parse(indentRes.body) as {
      ok: boolean;
      blocks: Array<{ role: string; text: string; indent?: number }>;
    };
    const item1 = indentParsed.blocks.find((b) => b.text.includes('1. TermPrism project'));
    const sub1 = indentParsed.blocks.find((b) => b.text.includes('Root Directory: TermPrismMarketing'));
    const item2 = indentParsed.blocks.find((b) => b.text.includes('2. InkMorph project'));
    const sub2 = indentParsed.blocks.find((b) => b.text.includes('Root Directory: apps/inkmorph-marketing'));
    assert.ok(item1 && sub1 && item2 && sub2, 'Expected parent and nested bullet blocks');
    assert.equal(item1.indent, 2);
    assert.equal(sub1.indent, 6);
    assert.equal(item2.indent, 2);
    assert.equal(sub2.indent, 6);

    sse.req.destroy();
  } finally {
    await bridge.stop();
  }
});
