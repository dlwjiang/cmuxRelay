import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import {
  WebPushManager,
  base64UrlDecode,
  base64UrlEncode,
  createVapidAuthHeader,
  encryptWebPushPayload,
  generateVapidKeyPair,
  isAllowedPushEndpoint,
  type PushFetchLike,
} from '../src/push.ts';
import { createBridgeServer, type BridgeServer } from '../src/server.ts';
import type { CmuxClient, StateSnapshot, WorkspaceSummary } from '../src/types.ts';

function decryptAes128GcmPayload(
  encrypted: Buffer,
  subscriberEcdh: crypto.ECDH,
  authSecret: Buffer
): Buffer {
  const salt = encrypted.subarray(0, 16);
  const recordSize = encrypted.readUInt32BE(16);
  const idLen = encrypted[20];
  assert.equal(idLen, 65);
  assert.ok(recordSize >= 64);

  const serverPub = encrypted.subarray(21, 21 + idLen);
  const ciphertextAndTag = encrypted.subarray(21 + idLen);
  const tag = ciphertextAndTag.subarray(ciphertextAndTag.length - 16);
  const ciphertext = ciphertextAndTag.subarray(0, ciphertextAndTag.length - 16);

  const sharedSecret = subscriberEcdh.computeSecret(serverPub);
  const userPub = subscriberEcdh.getPublicKey();
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), userPub, serverPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Strip trailing 0x00 padding and verify final-record 0x02 delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  assert.equal(padded[end], 0x02);
  return padded.subarray(0, end);
}

function makeSubscriberKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh,
    auth,
    keys: {
      p256dh: base64UrlEncode(ecdh.getPublicKey()),
      auth: base64UrlEncode(auth),
    },
  };
}

async function dispatchJson(
  bridge: BridgeServer,
  reqPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const reqStream = new PassThrough();
  const hdrs: Record<string, string> = {
    host: '127.0.0.1:4380',
    origin: 'http://127.0.0.1:4380',
    ...(options.body ? { 'content-type': 'application/json' } : {}),
  };
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    hdrs[k.toLowerCase()] = v;
  }
  const req = Object.assign(reqStream, {
    method: options.method ?? 'GET',
    url: reqPath,
    headers: hdrs,
    socket: { encrypted: false, remoteAddress: '127.0.0.1' },
  }) as unknown as http.IncomingMessage;

  if (options.body) {
    reqStream.end(JSON.stringify(options.body));
  } else {
    reqStream.end();
  }

  const resStream = new PassThrough();
  let status = 200;
  const res = Object.assign(resStream, {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    flushHeaders() {
      this.headersSent = true;
    },
  }) as unknown as http.ServerResponse;

  const chunks: Buffer[] = [];
  const done = new Promise<string>((resolve) => {
    resStream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    resStream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

  await bridge.handleRequest(req, res);
  const raw = await done;
  return { status, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

test('Web Push RFC 8291 aes128gcm encryption round-trips cleanly', () => {
  const sub = makeSubscriberKeys();
  const payload = {
    title: 'cmux',
    body: 'agy is ready',
    badge: 3,
    workspace: 'workspace:1',
    surface: 'surface:1',
  };
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = encryptWebPushPayload({
    plaintext,
    userPublicKey: sub.keys.p256dh,
    userAuthSecret: sub.keys.auth,
  });

  const decrypted = decryptAes128GcmPayload(encrypted, sub.ecdh, sub.auth);
  assert.deepEqual(JSON.parse(decrypted.toString('utf8')), payload);
});

test('Web Push RFC 8292 VAPID ES256 JWT verifies against exported public key', () => {
  const vapid = generateVapidKeyPair('mailto:test@cmux.dev');
  const pubBytes = base64UrlDecode(vapid.publicKey);
  assert.equal(pubBytes.length, 65);
  assert.equal(pubBytes[0], 0x04);

  const authHeader = createVapidAuthHeader({
    endpoint: 'https://web.push.apple.com/QBSomeEndpoint123',
    subject: vapid.subject,
    publicKey: vapid.publicKey,
    privateKey: crypto.createPrivateKey(vapid.privateKeyPem),
  });

  const match = /^vapid t=([^,]+),\s*k=(.+)$/.exec(authHeader);
  assert.ok(match, 'Authorization header should match RFC 8292 vapid format');
  const [, jwt, keyParam] = match;
  assert.equal(keyParam, vapid.publicKey);

  const [headerB64, claimsB64, sigB64] = jwt.split('.');
  const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
  const claims = JSON.parse(base64UrlDecode(claimsB64).toString('utf8'));
  assert.equal(header.alg, 'ES256');
  assert.equal(header.typ, 'JWT');
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.equal(claims.sub, 'mailto:test@cmux.dev');
  assert.ok(typeof claims.exp === 'number' && claims.exp > Math.floor(Date.now() / 1000));

  const pubKeyObj = crypto.createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: base64UrlEncode(pubBytes.subarray(1, 33)),
      y: base64UrlEncode(pubBytes.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const ok = crypto.verify(
    'sha256',
    Buffer.from(`${headerB64}.${claimsB64}`, 'utf8'),
    { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
    base64UrlDecode(sigB64)
  );
  assert.equal(ok, true);
});

test('Web Push endpoint allowlist blocks SSRF and allows standard browser push services', () => {
  assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/QABC123'), true);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=abc'), true);

  assert.equal(isAllowedPushEndpoint('http://web.push.apple.com/QABC123'), false);
  assert.equal(isAllowedPushEndpoint('https://127.0.0.1:4380/api/send'), false);
  assert.equal(isAllowedPushEndpoint('https://localhost/steal'), false);
  assert.equal(isAllowedPushEndpoint('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isAllowedPushEndpoint('https://evil.example.com/push'), false);
  assert.equal(isAllowedPushEndpoint('https://user:pass@web.push.apple.com/abc'), false);
});

test('WebPushManager persists VAPID keys/subscriptions and prunes 410 Gone endpoints', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-push-test-'));
  const statePath = path.join(tmpDir, 'push-state.json');
  const sub1 = makeSubscriberKeys();
  const sub2 = makeSubscriberKeys();
  const deliveries: Array<{ url: string; headers: Record<string, string>; body: Uint8Array }> = [];

  const mockFetch: PushFetchLike = async (url, init) => {
    deliveries.push({ url, headers: init.headers, body: init.body });
    if (url.includes('expired')) {
      return { status: 410, ok: false };
    }
    return { status: 201, ok: true };
  };

  try {
    const mgr1 = new WebPushManager({ statePath, fetchFn: mockFetch });
    const cfg1 = await mgr1.getPublicConfig();
    await mgr1.subscribe({
      endpoint: 'https://web.push.apple.com/active-device',
      keys: sub1.keys,
    });
    await mgr1.subscribe({
      endpoint: 'https://web.push.apple.com/expired-device',
      keys: sub2.keys,
    });

    // Reload from disk and ensure VAPID key + subscriptions survive restart
    const mgr2 = new WebPushManager({ statePath, fetchFn: mockFetch });
    const cfg2 = await mgr2.getPublicConfig();
    assert.equal(cfg2.publicKey, cfg1.publicKey);
    assert.equal(cfg2.subscriptionCount, 2);

    const res = await mgr2.sendToAll({
      title: 'cmux',
      body: 'agy is ready',
      badge: 2,
      tag: 'relay-ws-1',
      workspace: 'workspace:1',
    });
    assert.deepEqual(res, { sent: 1, failed: 1, pruned: 1 });
    assert.equal((await mgr2.getPublicConfig()).subscriptionCount, 1);

    const activeDelivery = deliveries.find((d) => d.url.endsWith('/active-device'));
    assert.ok(activeDelivery);
    assert.equal(activeDelivery.headers['Content-Encoding'], 'aes128gcm');
    assert.ok(activeDelivery.headers.Authorization.startsWith('vapid t='));
    const plain = decryptAes128GcmPayload(
      Buffer.from(activeDelivery.body),
      sub1.ecdh,
      sub1.auth
    );
    assert.equal(JSON.parse(plain.toString('utf8')).badge, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Bridge push endpoints, transition alerts, and badgeCount lifecycle work end-to-end', async () => {
  const sub = makeSubscriberKeys();
  const receivedPushes: Array<{ headers: Record<string, string>; payload: Record<string, unknown> }> = [];

  const mockFetch: PushFetchLike = async (_url, init) => {
    const plain = decryptAes128GcmPayload(Buffer.from(init.body), sub.ecdh, sub.auth);
    receivedPushes.push({
      headers: init.headers,
      payload: JSON.parse(plain.toString('utf8')) as Record<string, unknown>,
    });
    return { status: 201, ok: true };
  };

  let workspaces: WorkspaceSummary[] = [
    {
      ref: 'workspace:1',
      windowRef: 'window:1',
      title: 'alpha',
      selected: true,
      active: true,
      unreadCount: 0,
      status: 'working',
      sidebar: {
        available: true,
        ports: [],
        statuses: [],
        agents: [{ kind: 'agy', status: 'working', surfaceRef: 'surface:1' }],
        logs: [],
      },
      surfaces: [
        {
          ref: 'surface:1',
          title: 'agy',
          type: 'terminal',
          role: 'agent',
          activity: 'working',
          selected: true,
          focused: true,
          paneRef: 'pane:1',
          workspaceRef: 'workspace:1',
          windowRef: 'window:1',
        },
      ],
    },
    {
      ref: 'workspace:2',
      windowRef: 'window:1',
      title: 'beta',
      selected: false,
      active: false,
      unreadCount: 0,
      status: 'idle',
      sidebar: {
        available: true,
        ports: [],
        statuses: [],
        agents: [{ kind: 'claude', status: 'idle', surfaceRef: 'surface:2' }],
        logs: [],
      },
      surfaces: [
        {
          ref: 'surface:2',
          title: 'claude',
          type: 'terminal',
          role: 'agent',
          activity: 'idle',
          selected: true,
          focused: false,
          paneRef: 'pane:2',
          workspaceRef: 'workspace:2',
          windowRef: 'window:1',
        },
      ],
    },
  ];

  const screenTextBySurface: Record<string, string> = {
    'surface:1': 'Done refactoring.\n❯ ',
    'surface:2': '> Ready for next task',
  };

  const fakeClient: CmuxClient = {
    async getHealth() {
      return { ok: true, mockMode: true, cmuxReachable: true, transport: 'mock' };
    },
    async getState(): Promise<StateSnapshot> {
      return {
        revision: 'raw',
        timestamp: new Date().toISOString(),
        health: { ok: true, mockMode: true, cmuxReachable: true, transport: 'mock' },
        workspaces: structuredClone(workspaces),
        notifications: [],
      };
    },
    async readScreen({ surface }) {
      const text = screenTextBySurface[surface] ?? '';
      return {
        surfaceRef: surface,
        text,
        lines: text.split('\n').length,
        truncated: false,
        fetchedAt: new Date().toISOString(),
        hash: crypto.createHash('sha1').update(text).digest('hex').slice(0, 12),
      };
    },
    async sendText() {},
    async sendKey() {},
    async selectWorkspace() {},
    async newWorkspace() {
      return { raw: 'workspace:3' };
    },
    async closeSurface() {},
    async markNotificationRead() {},
    async dismissNotification() {},
    startEventStream() {
      return () => {};
    },
  };

  const pushManager = new WebPushManager({ statePath: null, fetchFn: mockFetch });
  const config = loadConfig({
    MOCK_MODE: '1',
    ALLOW_INSECURE_OPEN: '1',
    BRIDGE_TOKEN: 'test-token-123',
  });
  const bridge = createBridgeServer(config, fakeClient, {
    pushManager,
    pushCooldownMs: 0,
  });

  // Unauthenticated push config request is rejected
  const unauth = await dispatchJson(bridge, '/api/push/config');
  assert.equal(unauth.status, 401);

  const authHeaders = { authorization: 'Bearer test-token-123' };

  // Get VAPID public key
  const cfgRes = await dispatchJson(bridge, '/api/push/config', { headers: authHeaders });
  assert.equal(cfgRes.status, 200);
  assert.equal(typeof cfgRes.json.publicKey, 'string');
  assert.equal(cfgRes.json.subscriptionCount, 0);

  // SSRF endpoint rejected with 400
  const badSub = await dispatchJson(bridge, '/api/push/subscribe', {
    method: 'POST',
    headers: authHeaders,
    body: {
      subscription: {
        endpoint: 'https://127.0.0.1:9999/internal',
        keys: sub.keys,
      },
    },
  });
  assert.equal(badSub.status, 400);

  // Valid Apple push subscription accepted
  const goodSub = await dispatchJson(bridge, '/api/push/subscribe', {
    method: 'POST',
    headers: authHeaders,
    body: {
      subscription: {
        endpoint: 'https://web.push.apple.com/QTestDevice1',
        keys: sub.keys,
      },
    },
  });
  assert.equal(goodSub.status, 200);
  assert.equal(goodSub.json.subscriptionCount, 1);

  // Initial state seeds baseline without sending spurious pushes
  const s1 = await dispatchJson(bridge, '/api/state', { headers: authHeaders });
  assert.equal(s1.status, 200);
  assert.equal(s1.json.badgeCount, 0);
  assert.equal((s1.json.workspaces as WorkspaceSummary[])[0].justFinished, false);
  assert.equal((s1.json.workspaces as WorkspaceSummary[])[1].justFinished, false);
  assert.equal(receivedPushes.length, 0);

  // Transition workspace:1 from working -> idle while no SSE clients are connected
  workspaces[0].status = 'idle';
  workspaces[0].sidebar.agents[0].status = 'idle';
  workspaces[0].surfaces[0].activity = 'idle';

  const s2 = await dispatchJson(bridge, '/api/state?force=1', { headers: authHeaders });
  assert.equal(s2.status, 200);
  assert.equal(s2.json.badgeCount, 1);
  assert.equal((s2.json.workspaces as WorkspaceSummary[])[0].justFinished, true);
  assert.equal((s2.json.workspaces as WorkspaceSummary[])[1].justFinished, false);
  // Allow async fire-and-forget dispatch to finish
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(receivedPushes.length, 1);
  assert.equal(receivedPushes[0].payload.title, 'alpha');
  assert.equal(receivedPushes[0].payload.body, 'agy is ready');
  assert.equal(receivedPushes[0].payload.badge, 1);
  assert.equal(receivedPushes[0].payload.workspace, 'workspace:1');

  // Transition workspace:2 into needs_input -> high urgency push with badge: 2
  workspaces[1].status = 'needs_input';
  workspaces[1].sidebar.agents[0].status = 'needs_input';
  workspaces[1].surfaces[0].activity = 'needs_input';

  const s3 = await dispatchJson(bridge, '/api/state?force=1', { headers: authHeaders });
  assert.equal(s3.status, 200);
  assert.equal(s3.json.badgeCount, 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(receivedPushes.length, 2);
  assert.equal(receivedPushes[1].headers.Urgency, 'high');
  assert.equal(receivedPushes[1].payload.title, 'beta');
  assert.equal(receivedPushes[1].payload.body, 'claude needs your input');
  assert.equal(receivedPushes[1].payload.badge, 2);

  // Opening workspace:1 clears it from justFinishedWorkspaces -> moves to Standby, badge drops to 1
  const screenRes = await dispatchJson(
    bridge,
    '/api/screen?workspace=workspace:1&surface=surface:1',
    { headers: authHeaders }
  );
  assert.equal(screenRes.status, 200);
  const s4 = await dispatchJson(bridge, '/api/state', { headers: authHeaders });
  assert.equal(s4.json.badgeCount, 1);
  assert.equal((s4.json.workspaces as WorkspaceSummary[])[0].justFinished, false);
  assert.equal((s4.json.workspaces as WorkspaceSummary[])[0].status, 'idle');

  // Working -> idle again, then dismissing via /api/notifications/read clears justFinished to Standby
  workspaces[0].status = 'working';
  workspaces[0].sidebar.agents[0].status = 'working';
  workspaces[0].surfaces[0].activity = 'working';
  const s4Working = await dispatchJson(bridge, '/api/state?force=1', { headers: authHeaders });
  assert.equal((s4Working.json.workspaces as WorkspaceSummary[])[0].justFinished, false);

  workspaces[0].status = 'idle';
  workspaces[0].sidebar.agents[0].status = 'idle';
  workspaces[0].surfaces[0].activity = 'idle';
  const s4Done = await dispatchJson(bridge, '/api/state?force=1', { headers: authHeaders });
  assert.equal((s4Done.json.workspaces as WorkspaceSummary[])[0].justFinished, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(receivedPushes.length, 3);

  const dismissRes = await dispatchJson(bridge, '/api/notifications/read', {
    method: 'POST',
    headers: authHeaders,
    body: { workspace: 'workspace:1' },
  });
  assert.equal(dismissRes.status, 200);
  const s4Standby = await dispatchJson(bridge, '/api/state', { headers: authHeaders });
  assert.equal((s4Standby.json.workspaces as WorkspaceSummary[])[0].justFinished, false);
  assert.equal((s4Standby.json.workspaces as WorkspaceSummary[])[0].status, 'idle');

  // Test push endpoint sends immediately
  const testPushRes = await dispatchJson(bridge, '/api/push/test', {
    method: 'POST',
    headers: authHeaders,
    body: { endpoint: 'https://web.push.apple.com/QTestDevice1' },
  });
  assert.equal(testPushRes.status, 200);
  assert.equal(testPushRes.json.sent, 1);
  assert.equal(receivedPushes.length, 4);

  // Unsubscribe removes endpoint
  const unsubRes = await dispatchJson(bridge, '/api/push/unsubscribe', {
    method: 'POST',
    headers: authHeaders,
    body: { endpoint: 'https://web.push.apple.com/QTestDevice1' },
  });
  assert.equal(unsubRes.status, 200);
  assert.equal(unsubRes.json.removed, true);
  assert.equal(unsubRes.json.subscriptionCount, 0);

  await bridge.stop();
});
