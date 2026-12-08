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
    assert.equal(status.model, 'v6-tiny');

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
    assert.equal(parsed.irVersion, 6);
    assert.equal(parsed.stats.model, 'v6-tiny');
    assert.equal(parsed.stats.irVersion, 6);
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
    const prismData = prismFrame.data as { surfaceRef: string; irVersion?: number; blocks: unknown[]; stats: { model: string } };
    assert.equal(prismData.surfaceRef, 'surface:1');
    assert.equal(prismData.irVersion, 6);
    assert.ok(Array.isArray(prismData.blocks) && prismData.blocks.length > 0);
    assert.equal(prismData.stats.model, 'v6-tiny');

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
      visibleBlocks.some((b) => (b.role === 'hud' || b.role === 'prompt') && b.text.trim() === '>'),
      'Expected composer prompt block to be preserved as hud/prompt'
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

    // 4. v6-tiny emits native @list_item blocks and preserves rules inside fenced code blocks
    const listAndFenceSample = [
      'Here is the summary:',
      '1. Runtime sync: Pulled canonical runtime with diff/fence preservation.',
      '2. Model upgrade: Switched default ONNX weights to v6-tiny.',
      '• Lead-in alpha: Verified sibling bullet boundaries.',
      '• Lead-in beta: Verified zero false widgets.',
      '```text',
      '────────────────────────────────────────',
      'keep inside fence',
      '```',
    ].join('\n');

    const v6Res = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v6-lists',
        text: listAndFenceSample,
        paneWidth: 100,
      }),
    });
    assert.equal(v6Res.status, 200);
    const v6Parsed = JSON.parse(v6Res.body) as {
      ok: boolean;
      irVersion?: number;
      blocks: Array<{ role: string; text: string; listItem?: { marker: string; ordered: boolean; level: number } }>;
      stats: { model: string };
    };
    assert.equal(v6Parsed.stats.model, 'v6-tiny');
    assert.equal(v6Parsed.irVersion, 6);
    const listBlocks = v6Parsed.blocks.filter((b) => b.role === 'list_item');
    assert.ok(
      listBlocks.some((b) => b.text.includes('1. Runtime sync:') && b.listItem?.ordered === true) &&
        listBlocks.some((b) => b.text.includes('2. Model upgrade:') && b.listItem?.ordered === true),
      'Expected numbered list items to emit as @list_item blocks'
    );
    assert.ok(
      listBlocks.some((b) => b.text.includes('Lead-in alpha:') && b.listItem?.ordered === false) &&
        listBlocks.some((b) => b.text.includes('Lead-in beta:') && b.listItem?.ordered === false),
      'Expected bullet list items to emit as @list_item blocks'
    );
    assert.ok(
      v6Parsed.blocks.some(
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

    // 6. Shaded ANSI background prompt lines emit native @user_turn with bgKind: 'neutral', and dividers/tool summaries carry v5 metadata
    const bgPromptSample = [
      '\x1b[48;5;236m\x1b[34m>\x1b[39m can we add version tracking?\x1b[0m',
      '─── Conversation compacted ───',
      '● Explored 1 file (index.html)',
      '\x1b[2m… 18 more actions (17 reads, 1 command) …\x1b[0m',
      'Added synced version reporting across UI and bridge.',
    ].join('\n');
    const bgRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v5-bg-prompt',
        text: bgPromptSample,
        paneWidth: 100,
      }),
    });
    assert.equal(bgRes.status, 200);
    const bgParsed = JSON.parse(bgRes.body) as {
      ok: boolean;
      blocks: Array<{
        role: string;
        text: string;
        hasBg?: boolean;
        bgKind?: string;
        isDim?: boolean;
        divider?: { label: string };
        toolCall?: { kind: string; count: number | null };
      }>;
    };
    const shadedBlock = bgParsed.blocks.find((b) => b.text.includes('can we add version tracking?'));
    const dividerBlock = bgParsed.blocks.find((b) => b.role === 'divider');
    const summaryToolBlock = bgParsed.blocks.find((b) => b.text.includes('18 more actions'));
    const plainBlock = bgParsed.blocks.find((b) => b.text.includes('Added synced version reporting'));
    assert.ok(shadedBlock && plainBlock, 'Expected both shaded prompt and plain prose blocks');
    assert.equal(shadedBlock.role, 'user_turn');
    assert.equal(shadedBlock.hasBg, true);
    assert.equal(shadedBlock.bgKind, 'neutral');
    assert.equal(plainBlock.hasBg, undefined);
    assert.ok(dividerBlock, 'Expected native v5 @divider block');
    assert.equal(dividerBlock.divider?.label, 'Conversation compacted');
    assert.ok(summaryToolBlock, 'Expected collapsed actions summary block');
    assert.equal(summaryToolBlock.role, 'tool_call');
    assert.equal(summaryToolBlock.toolCall?.kind, 'summary');
    assert.equal(summaryToolBlock.isDim, true);

    // 7. Checklist items emit native @checklist_item with states, and bare `>` + `esc to cancel` emit as separate @hud blocks
    const checklistSample = [
      '⡇ 3/5 steps · Synchronizing preset selection states across ... 1m 19s',
      '└  ✓ Inspect CSS and JS bindings',
      '   ✓ Update CSS for streamlined layout',
      '   ● Simplify HTML body and Studio chrome',
      '   ○ Verify syntax, IDs, and lab checks',
      '>',
      'esc to cancel                       auto · Gemini 4 Neon · high',
    ].join('\n');
    const clRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v5-checklist-breaks',
        text: checklistSample,
        paneWidth: 100,
      }),
    });
    assert.equal(clRes.status, 200);
    const clParsed = JSON.parse(clRes.body) as {
      ok: boolean;
      hud?: { hints: string[]; statusLines: string[] };
      blocks: Array<{ role: string; text: string; checklistItem?: { state: string; marker: string } }>;
    };
    const inspectBlock = clParsed.blocks.find((b) => b.text.includes('Inspect CSS and JS bindings'));
    const updateBlock = clParsed.blocks.find((b) => b.text.includes('Update CSS for streamlined layout'));
    const simplifyBlock = clParsed.blocks.find((b) => b.text.includes('Simplify HTML body'));
    const verifyBlock = clParsed.blocks.find((b) => b.text.includes('Verify syntax, IDs'));
    assert.ok(inspectBlock && updateBlock && simplifyBlock && verifyBlock, 'Expected all checklist items');
    assert.equal(inspectBlock.role, 'checklist_item');
    assert.equal(inspectBlock.checklistItem?.state, 'done');
    assert.equal(simplifyBlock.role, 'checklist_item');
    assert.equal(simplifyBlock.checklistItem?.state, 'active');
    assert.equal(verifyBlock.role, 'checklist_item');
    assert.equal(verifyBlock.checklistItem?.state, 'pending');
    assert.ok(!inspectBlock.text.includes('Update CSS'), 'Checklist items must not unwrap together');
    assert.ok(!simplifyBlock.text.includes('Verify syntax'), 'Active and pending checklist items must stay separate');
    const footerBlock = clParsed.blocks.find((b) => b.text.includes('esc to cancel'));
    assert.ok(footerBlock, 'Expected esc to cancel footer block');
    assert.equal(footerBlock.role, 'hud');
    assert.ok(!footerBlock.text.trimStart().startsWith('>'), 'Footer must not merge with bare > prompt');
    assert.ok(clParsed.hud && clParsed.hud.hints.some((h) => h.includes('esc to cancel')));

    // 8. v6-tiny handles all 4 agy field regressions: bg-drop multi-line user_turn,
    //    preformatted block-art splash banner, bare `>` exit-hint isolation, and shell promptKind.
    const v6FieldSample = [
      'davidjiang@David-J-Macbook Collab % agy',
      '[TUN]',
      '     ▄▄▄▄         Antigravity CLI 1.5.25',
      '    ██▀▀██        dlwjiang@gmail.com (Google AI Ultra)',
      '   ██    ██       Gemini 4 Neon (High)',
      '  ▄██▄▄▄▄██▄      ~/Documents/GitHub/Collab',
      '',
      '\x1b[48;5;236m> so on the deployed thing i get\x1b[0m',
      "  Loading 2.88 MB.. stuck there forever, is this b/c we're etyring to get from",
      '  huggin face or sth?',
      '',
      '\x1b[2m○ Thought for 1m 17s\x1b[0m',
      'Fixed the asset path.',
      '',
      '  >',
      '',
      '  Resume with -c (or command below):',
      '  agy --conversation=db0a5d54-12d1-43a6-9857-ced9294b313a',
    ].join('\n');
    const v6FieldRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v6-field-repros',
        text: v6FieldSample,
        paneWidth: 80,
      }),
    });
    assert.equal(v6FieldRes.status, 200);
    const v6FieldParsed = JSON.parse(v6FieldRes.body) as {
      ok: boolean;
      irVersion?: number;
      blocks: Array<{
        role: string;
        text: string;
        promptKind?: 'agent' | 'shell';
        preformatted?: boolean;
      }>;
    };
    assert.equal(v6FieldParsed.irVersion, 6);
    const shellBlock = v6FieldParsed.blocks.find((b) => b.text.includes('Collab % agy'));
    assert.ok(shellBlock, 'Expected shell prompt block');
    assert.equal(shellBlock.role, 'prompt');
    assert.equal(shellBlock.promptKind, 'shell');

    const bannerBlock = v6FieldParsed.blocks.find((b) => b.role === 'banner');
    assert.ok(bannerBlock, 'Expected preformatted splash banner block');
    assert.equal(bannerBlock.preformatted, true);
    assert.ok(
      bannerBlock.text.startsWith('     ▄▄▄▄         Antigravity CLI 1.5.25\n    ██▀▀██'),
      `Expected preserved pyramid spacing in banner, got: ${JSON.stringify(bannerBlock.text)}`
    );

    const userTurnBlock = v6FieldParsed.blocks.find(
      (b) => b.role === 'user_turn' && b.text.includes('so on the deployed thing i get')
    );
    assert.ok(userTurnBlock, 'Expected multi-line bg-drop user_turn block');
    assert.equal(userTurnBlock.promptKind, 'agent');
    assert.ok(
      userTurnBlock.text.includes('Loading 2.88 MB..') && userTurnBlock.text.includes('huggin face or sth?'),
      `Expected continuation lines merged into user_turn, got: ${JSON.stringify(userTurnBlock.text)}`
    );

    const resumeBlock = v6FieldParsed.blocks.find((b) => b.text.includes('Resume with -c'));
    assert.ok(resumeBlock, 'Expected Resume with -c exit hint block');
    assert.notEqual(resumeBlock.role, 'user_turn');
    assert.notEqual(resumeBlock.role, 'prompt');

    // 9. v6.1-tiny handles borderless-outer Unicode multi-line wrapped Markdown tables
    //    (e.g. agy / Claude / Codex output) as a single structured table block with merged logical rows.
    const wrappedTableSample = [
      '  Existing Communities Worth Knowing (Mapped to Kanso SRS)',
      '',
      '  1. Core SRS & Flashcards (highest intent, strictest self-promo rules)',
      '',
      '  Subreddit          │ Size (approx.) │ Vibe & How to Approach',
      '  ───────────────────┼────────────────┼─────────────────────────────────',
      '  r/Anki             │ ~210k+         │ The center of gravity for SRS.',
      '                     │                │ Never pitch an "Anki killer."',
      '                     │                │ Lead with free standalone gifts',
      '  r/spacedrepetition │ ~10-15k        │ Smaller, slower, and much more',
      '                     │                │ open to non-Anki tools,',
      '                     │                │ FSRS/RWKV scheduler discussions,',
      '  r/medicalschoolanki│ ~175k+ / large │ Deep AnKing/AnkiHub territory.',
      '  / r/Mcat           │                │ Only share backlog-recovery math',
      '                     │                │ or the simulator — don\'t try to',
      '                     │                │ convert them off Anki.',
    ].join('\n');
    const wrappedTableRes = await dispatch(bridge, '/api/termprism/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface: 'surface:v61-wrapped-table',
        text: wrappedTableSample,
        paneWidth: 72,
      }),
    });
    assert.equal(wrappedTableRes.status, 200);
    const wrappedTableParsed = JSON.parse(wrappedTableRes.body) as {
      ok: boolean;
      irVersion?: number;
      blocks: Array<{
        role: string;
        text: string;
        table?: { headers: string[] | null; rows: string[][]; alignments: string[] } | null;
      }>;
      stats: { runtimeVersion: string };
    };
    assert.equal(wrappedTableParsed.irVersion, 6);
    assert.equal(wrappedTableParsed.stats.runtimeVersion, '6.0.0');
    const tableBlocks = wrappedTableParsed.blocks.filter((b) => b.role === 'table');
    assert.equal(tableBlocks.length, 1, `Expected 1 table block, got ${tableBlocks.length}`);
    assert.equal(
      wrappedTableParsed.blocks.filter((b) => b.role === 'error' || b.role === 'code_diff').length,
      0,
      'Expected zero error/code_diff leakage on borderless-outer wrapped Markdown table'
    );
    assert.ok(tableBlocks[0].table, 'Expected parsed table metadata on wrapped Markdown table');
    assert.deepEqual(tableBlocks[0].table.headers, [
      'Subreddit',
      'Size (approx.)',
      'Vibe & How to Approach',
    ]);
    assert.equal(tableBlocks[0].table.rows.length, 3);
    assert.equal(tableBlocks[0].table.rows[0][0], 'r/Anki');
    assert.equal(tableBlocks[0].table.rows[0][1], '~210k+');
    assert.ok(tableBlocks[0].table.rows[0][2].includes('Never pitch an "Anki killer."'));
    assert.ok(tableBlocks[0].table.rows[0][2].includes('Lead with free standalone gifts'));
    assert.equal(tableBlocks[0].table.rows[1][0], 'r/spacedrepetition');
    assert.ok(tableBlocks[0].table.rows[1][2].includes('FSRS/RWKV scheduler discussions,'));
    assert.equal(tableBlocks[0].table.rows[2][0], 'r/medicalschoolanki / r/Mcat');
    assert.equal(tableBlocks[0].table.rows[2][1], '~175k+ / large');
    assert.ok(tableBlocks[0].table.rows[2][2].includes('convert them off Anki.'));

    sse.req.destroy();
  } finally {
    await bridge.stop();
  }
});

test('parseAnsiLine tracks ANSI background kind without altering foreground neural styles', async () => {
  const runtimeMod = (await import('../vendor/termprism/termprism_runtime.mjs')) as {
    parseAnsiLine: (line: string) => {
      plain: string;
      styles: number[][];
      bgFlags: number[];
      bgKinds: number[];
    };
  };
  const shaded = runtimeMod.parseAnsiLine('\x1b[48;5;236m\x1b[34m> hi\x1b[49m plain\x1b[0m');
  assert.equal(shaded.plain, '> hi plain');
  // First 4 chars ("> hi") have neutral bg (bgFlags=1, bgKinds=1); chars after SGR 49 (" plain") clear bg
  assert.equal(shaded.bgFlags[0], 1);
  assert.equal(shaded.bgKinds[0], 1);
  assert.equal(shaded.bgFlags[3], 1);
  assert.equal(shaded.bgFlags[5], 0);
  assert.equal(shaded.bgKinds[5], 0);
  // Foreground neural feature vector remains 5-element tuple
  assert.equal(shaded.styles[0].length, 5);
});

test('TermPrism worker coalesces burst frames to latest state and auto-respawns after crash', async (t) => {
  const manager = new TermPrismManager();
  if (!manager.getStatus().available) {
    t.skip('TermPrism binary assets not installed locally');
    return;
  }

  try {
    // 1. Warm up worker thread
    const warm = await manager.parseSurface('surface:burst', 'Initial warm frame');
    assert.ok(warm.blocks.length >= 1);
    assert.equal(manager.getRuntimeCounters().workerStarts, 1);
    assert.equal(manager.getRuntimeCounters().workerReady, true);

    // 2. Fire 4 distinct snapshots concurrently on the same surface:
    // frame 1 executes immediately; frames 2 & 3 coalesce into frame 4 (trailing latest guaranteed)
    const f1 = manager.parseSurface('surface:burst', '> turn 1\n● Explored 1 file (a.ts)\nFrame one output.');
    const f2 = manager.parseSurface('surface:burst', '> turn 2\n● Explored 1 file (b.ts)\nFrame two output.');
    const f3 = manager.parseSurface('surface:burst', '> turn 3\n● Explored 1 file (c.ts)\nFrame three output.');
    const f4 = manager.parseSurface('surface:burst', '> turn 4\n● Explored 1 file (d.ts)\nFrame four final output.');

    const [r1, r2, r3, r4] = await Promise.all([f1, f2, f3, f4]);
    assert.ok(r1.blocks.some((b) => b.text.includes('Frame one output')));
    assert.ok(r4.blocks.some((b) => b.text.includes('Frame four final output')));
    assert.equal(r2.hash, r4.hash, 'Superseded queued parse should resolve with latest coalesced result');
    assert.equal(r3.hash, r4.hash, 'Superseded queued parse should resolve with latest coalesced result');
    assert.ok(
      manager.getRuntimeCounters().coalescedSkips >= 2,
      `Expected >=2 coalesced skips, got ${manager.getRuntimeCounters().coalescedSkips}`
    );

    // 3. Simulate unexpected worker termination and verify transparent auto-respawn
    await manager._terminateWorkerForTest();
    const afterCrash = await manager.parseSurface(
      'surface:burst',
      '> after crash\nWorker respawned cleanly and parsed this line.'
    );
    assert.ok(afterCrash.blocks.some((b) => b.text.includes('Worker respawned cleanly')));
    assert.equal(manager.getRuntimeCounters().workerStarts, 2);
  } finally {
    await manager.dispose();
  }
});

test('POST /api/events/select supports fast-path SSE liveness ping for quick resume', async () => {
  const config = loadConfig({
    MOCK_MODE: '1',
    ALLOW_INSECURE_OPEN: '1',
  });
  const bridge = createBridgeServer(config, new MockCmuxClient());

  try {
    const sse = createMockReqRes('/api/events?workspace=workspace:1&surface=surface:1&brief=0&delta=1&events=0&prism=0');
    let sseBuf = '';
    sse.resStream.on('data', (chunk) => {
      sseBuf += Buffer.from(chunk).toString('utf8');
    });
    await bridge.handleRequest(sse.req, sse.res);

    const readyFrame = parseSseFrames(sseBuf).find((f) => f.event === 'ready');
    assert.ok(readyFrame, 'Expected ready frame');
    const clientId = (readyFrame.data as { clientId: string }).clientId;
    const pingsBefore = parseSseFrames(sseBuf).filter((f) => f.event === 'ping').length;

    const pingRes = await dispatch(bridge, '/api/events/select', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId, ping: true }),
    });
    assert.equal(pingRes.status, 200);
    const pingBody = JSON.parse(pingRes.body) as { ok: boolean; pinged: boolean };
    assert.equal(pingBody.ok, true);
    assert.equal(pingBody.pinged, true);

    const pingsAfter = parseSseFrames(sseBuf).filter((f) => f.event === 'ping').length;
    assert.equal(pingsAfter, pingsBefore + 1, 'Expected immediate SSE ping frame on the live stream');

    sse.req.destroy();
  } finally {
    await bridge.stop();
  }
});
