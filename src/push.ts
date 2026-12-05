import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface StoredPushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  identity?: string;
  userAgent?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PushPayload {
  title: string;
  body: string;
  badge: number;
  tag?: string;
  workspace?: string;
  surface?: string;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
}

interface PersistedPushState {
  version: 1;
  vapid: {
    subject: string;
    publicKey: string;
    privateKeyPem: string;
  };
  subscriptions: StoredPushSubscription[];
}

export interface PushSendResult {
  sent: number;
  failed: number;
  pruned: number;
}

export type PushFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: Uint8Array;
    signal?: AbortSignal;
  }
) => Promise<{ status: number; ok: boolean }>;

const DEFAULT_VAPID_SUBJECT = 'mailto:relay@cmux.dev';
const MAX_SUBSCRIPTIONS = 16;
const PUSH_TIMEOUT_MS = 8000;
const RECORD_SIZE = 4096;

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
  '.push.samsungosp.com',
];
const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  'web.push.apple.com',
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
]);

export function base64UrlEncode(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString('base64url');
}

export function base64UrlDecode(str: string): Buffer {
  const normalized = str.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

/**
 * Validate Web Push subscription endpoint to prevent SSRF.
 * Strictly allows known browser push providers over HTTPS.
 */
export function isAllowedPushEndpoint(endpoint: string, allowCustomForTest = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    if (allowCustomForTest && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
      return true;
    }
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (allowCustomForTest) return true;
  if (ALLOWED_PUSH_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

/**
 * Generate a P-256 VAPID keypair with a 65-byte uncompressed public key (base64url).
 */
export function generateVapidKeyPair(subject = DEFAULT_VAPID_SUBJECT): {
  subject: string;
  publicKey: string;
  privateKeyPem: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) {
    throw new Error('Failed to export VAPID public key coordinates');
  }
  const x = base64UrlDecode(jwk.x);
  const y = base64UrlDecode(jwk.y);
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  if (uncompressed.length !== 65) {
    throw new Error(`Unexpected VAPID public key length: ${uncompressed.length}`);
  }
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    subject,
    publicKey: base64UrlEncode(uncompressed),
    privateKeyPem,
  };
}

/**
 * Build an RFC 8292 VAPID ES256 Authorization header (`vapid t=..., k=...`).
 */
export function createVapidAuthHeader(params: {
  endpoint: string;
  subject: string;
  publicKey: string;
  privateKey: crypto.KeyObject;
  expirationSeconds?: number;
}): string {
  const origin = new URL(params.endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + (params.expirationSeconds ?? 12 * 3600);
  const headerB64 = base64UrlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8'));
  const payloadB64 = base64UrlEncode(
    Buffer.from(JSON.stringify({ aud: origin, exp, sub: params.subject }), 'utf8')
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: params.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${params.publicKey}`;
}

/**
 * Encrypt a Web Push payload per RFC 8291 (aes128gcm content encoding + RFC 8188 header).
 */
export function encryptWebPushPayload(params: {
  plaintext: Buffer | string;
  userPublicKey: string;
  userAuthSecret: string;
  salt?: Buffer;
  senderEcdh?: crypto.ECDH;
}): Buffer {
  const uaPublic = base64UrlDecode(params.userPublicKey);
  const authSecret = base64UrlDecode(params.userAuthSecret);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid subscriber p256dh public key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscriber auth secret');
  }

  const plaintextBuf =
    typeof params.plaintext === 'string' ? Buffer.from(params.plaintext, 'utf8') : params.plaintext;
  // Single-record payload cap (RFC 8188 record size 4096 minus 16-byte tag and 1-byte delimiter)
  if (plaintextBuf.length > RECORD_SIZE - 17) {
    throw new Error('Push payload exceeds single aes128gcm record limit');
  }

  const senderEcdh = params.senderEcdh ?? crypto.createECDH('prime256v1');
  if (!params.senderEcdh) {
    senderEcdh.generateKeys();
  }
  const asPublic = senderEcdh.getPublicKey();
  const salt = params.salt ?? crypto.randomBytes(16);
  const ecdhSecret = senderEcdh.computeSecret(uaPublic);

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  // RFC 8291 Section 3.4: CEK (16 bytes) and Nonce (12 bytes)
  const cekInfo = Buffer.from('Content-Encoding: aes128gcm\0', 'utf8');
  const nonceInfo = Buffer.from('Content-Encoding: nonce\0', 'utf8');
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, cekInfo, 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, nonceInfo, 12));

  // RFC 8188 final record delimiter 0x02
  const padded = Buffer.concat([plaintextBuf, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 coding header: salt(16) || rs(4, BE) || idlen(1) || keyid(65)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext]);
}

export function validateSubscriptionInput(
  raw: unknown,
  allowCustomEndpoint = false
): { endpoint: string; keys: { p256dh: string; auth: string } } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid push subscription payload');
  }
  const obj = raw as Record<string, unknown>;
  const endpoint = typeof obj.endpoint === 'string' ? obj.endpoint.trim() : '';
  if (!endpoint || endpoint.length > 2048 || !isAllowedPushEndpoint(endpoint, allowCustomEndpoint)) {
    throw new Error('Unsupported or invalid push endpoint');
  }
  const keysObj =
    obj.keys && typeof obj.keys === 'object' && !Array.isArray(obj.keys)
      ? (obj.keys as Record<string, unknown>)
      : null;
  const p256dh = typeof keysObj?.p256dh === 'string' ? keysObj.p256dh.trim() : '';
  const auth = typeof keysObj?.auth === 'string' ? keysObj.auth.trim() : '';
  if (!p256dh || !auth) {
    throw new Error('Missing push encryption keys (p256dh, auth)');
  }
  const pubBuf = base64UrlDecode(p256dh);
  const authBuf = base64UrlDecode(auth);
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw new Error('Invalid p256dh key format');
  }
  if (authBuf.length !== 16) {
    throw new Error('Invalid auth secret format');
  }
  return {
    endpoint,
    keys: {
      p256dh: base64UrlEncode(pubBuf),
      auth: base64UrlEncode(authBuf),
    },
  };
}

export function defaultPushStatePath(): string {
  return path.join(os.homedir(), '.local', 'state', 'cmux-remote', 'push-state.json');
}

export class WebPushManager {
  private readonly statePath: string | null;
  private readonly allowCustomEndpoint: boolean;
  private readonly fetchFn: PushFetchLike;
  private state: PersistedPushState | null = null;
  private privateKeyObj: crypto.KeyObject | null = null;
  private initPromise: Promise<PersistedPushState> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options?: {
    statePath?: string | null;
    allowCustomEndpoint?: boolean;
    fetchFn?: PushFetchLike;
  }) {
    this.statePath = options?.statePath === undefined ? defaultPushStatePath() : options.statePath;
    this.allowCustomEndpoint = Boolean(options?.allowCustomEndpoint);
    this.fetchFn =
      options?.fetchFn ??
      ((url, init) =>
        fetch(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: init.signal,
        }));
  }

  private async loadOrCreateState(): Promise<PersistedPushState> {
    if (this.state) return this.state;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      if (this.statePath) {
        try {
          const raw = await fs.readFile(this.statePath, 'utf8');
          const parsed = JSON.parse(raw) as Partial<PersistedPushState>;
          if (
            parsed?.vapid?.publicKey &&
            parsed?.vapid?.privateKeyPem &&
            Array.isArray(parsed.subscriptions)
          ) {
            const keyObj = crypto.createPrivateKey(parsed.vapid.privateKeyPem);
            const validSubs = parsed.subscriptions.filter((s) => {
              try {
                validateSubscriptionInput(s, this.allowCustomEndpoint);
                return true;
              } catch {
                return false;
              }
            });
            this.privateKeyObj = keyObj;
            this.state = {
              version: 1,
              vapid: {
                subject: parsed.vapid.subject || DEFAULT_VAPID_SUBJECT,
                publicKey: parsed.vapid.publicKey,
                privateKeyPem: parsed.vapid.privateKeyPem,
              },
              subscriptions: validSubs.slice(-MAX_SUBSCRIPTIONS),
            };
            return this.state;
          }
        } catch {
          // Create fresh VAPID keypair below
        }
      }

      const vapid = generateVapidKeyPair(DEFAULT_VAPID_SUBJECT);
      this.privateKeyObj = crypto.createPrivateKey(vapid.privateKeyPem);
      this.state = {
        version: 1,
        vapid,
        subscriptions: [],
      };
      await this.persist();
      return this.state;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private persist(): Promise<void> {
    if (!this.statePath || !this.state) return Promise.resolve();
    const targetPath = this.statePath;
    const snapshotJson = JSON.stringify(this.state, null, 2);
    this.persistChain = this.persistChain
      .then(async () => {
        const dir = path.dirname(targetPath);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(tmpPath, snapshotJson, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tmpPath, targetPath);
      })
      .catch(() => {
        // Non-fatal persistence failure (keep in-memory state working)
      });
    return this.persistChain;
  }

  async init(): Promise<void> {
    await this.loadOrCreateState();
  }

  hasSubscriptions(): boolean {
    return (this.state?.subscriptions.length ?? 0) > 0;
  }

  getPublicInfo(): { supported: true; publicKey: string; subscriptionCount: number } | null {
    if (!this.state) return null;
    return {
      supported: true,
      publicKey: this.state.vapid.publicKey,
      subscriptionCount: this.state.subscriptions.length,
    };
  }

  async getPublicConfig(): Promise<{
    supported: true;
    publicKey: string;
    subscriptionCount: number;
  }> {
    const st = await this.loadOrCreateState();
    return {
      supported: true,
      publicKey: st.vapid.publicKey,
      subscriptionCount: st.subscriptions.length,
    };
  }

  async subscribe(
    rawSubscription: unknown,
    meta?: { identity?: string; userAgent?: string }
  ): Promise<{ endpoint: string; subscriptionCount: number }> {
    const st = await this.loadOrCreateState();
    const validated = validateSubscriptionInput(rawSubscription, this.allowCustomEndpoint);
    const now = new Date().toISOString();
    const existingIdx = st.subscriptions.findIndex((s) => s.endpoint === validated.endpoint);
    if (existingIdx >= 0) {
      st.subscriptions[existingIdx] = {
        ...st.subscriptions[existingIdx],
        keys: validated.keys,
        identity: meta?.identity ?? st.subscriptions[existingIdx].identity,
        userAgent: meta?.userAgent?.slice(0, 160) ?? st.subscriptions[existingIdx].userAgent,
        updatedAt: now,
      };
    } else {
      st.subscriptions.push({
        endpoint: validated.endpoint,
        keys: validated.keys,
        identity: meta?.identity,
        userAgent: meta?.userAgent?.slice(0, 160),
        createdAt: now,
        updatedAt: now,
      });
      if (st.subscriptions.length > MAX_SUBSCRIPTIONS) {
        st.subscriptions.splice(0, st.subscriptions.length - MAX_SUBSCRIPTIONS);
      }
    }
    await this.persist();
    return {
      endpoint: validated.endpoint,
      subscriptionCount: st.subscriptions.length,
    };
  }

  async unsubscribe(endpoint: string): Promise<{ removed: boolean; subscriptionCount: number }> {
    const st = await this.loadOrCreateState();
    const clean = endpoint.trim();
    const before = st.subscriptions.length;
    st.subscriptions = st.subscriptions.filter((s) => s.endpoint !== clean);
    const removed = st.subscriptions.length !== before;
    if (removed) {
      await this.persist();
    }
    return {
      removed,
      subscriptionCount: st.subscriptions.length,
    };
  }

  async sendToEndpoint(endpoint: string, payload: PushPayload): Promise<PushSendResult> {
    const st = await this.loadOrCreateState();
    const target = st.subscriptions.find((s) => s.endpoint === endpoint.trim());
    if (!target) {
      return { sent: 0, failed: 1, pruned: 0 };
    }
    return this.deliverToTargets(st, [target], payload);
  }

  async sendToAll(payload: PushPayload): Promise<PushSendResult> {
    const st = await this.loadOrCreateState();
    if (st.subscriptions.length === 0) {
      return { sent: 0, failed: 0, pruned: 0 };
    }
    return this.deliverToTargets(st, [...st.subscriptions], payload);
  }

  private async deliverToTargets(
    st: PersistedPushState,
    targets: StoredPushSubscription[],
    payload: PushPayload
  ): Promise<PushSendResult> {
    const privateKey = this.privateKeyObj ?? crypto.createPrivateKey(st.vapid.privateKeyPem);
    const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8');
    let sent = 0;
    let failed = 0;
    const expiredEndpoints = new Set<string>();

    await Promise.all(
      targets.map(async (sub) => {
        try {
          const encrypted = encryptWebPushPayload({
            plaintext: jsonBytes,
            userPublicKey: sub.keys.p256dh,
            userAuthSecret: sub.keys.auth,
          });
          const authHeader = createVapidAuthHeader({
            endpoint: sub.endpoint,
            subject: st.vapid.subject,
            publicKey: st.vapid.publicKey,
            privateKey,
          });
          const headers: Record<string, string> = {
            Authorization: authHeader,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: '300',
            Urgency: payload.urgency ?? 'normal',
          };
          if (payload.tag) {
            // Topic header allows push services to collapse superseded alerts for the same workspace
            const safeTopic = payload.tag.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
            if (safeTopic) headers.Topic = safeTopic;
          }

          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), PUSH_TIMEOUT_MS);
          timer.unref?.();
          try {
            const res = await this.fetchFn(sub.endpoint, {
              method: 'POST',
              headers,
              body: encrypted,
              signal: ac.signal,
            });
            if (res.status >= 200 && res.status < 300) {
              sent += 1;
            } else if (res.status === 404 || res.status === 410) {
              expiredEndpoints.add(sub.endpoint);
              failed += 1;
            } else {
              failed += 1;
            }
          } finally {
            clearTimeout(timer);
          }
        } catch {
          failed += 1;
        }
      })
    );

    let pruned = 0;
    if (expiredEndpoints.size > 0) {
      const before = st.subscriptions.length;
      st.subscriptions = st.subscriptions.filter((s) => !expiredEndpoints.has(s.endpoint));
      pruned = before - st.subscriptions.length;
      if (pruned > 0) {
        await this.persist();
      }
    }

    return { sent, failed, pruned };
  }
}
