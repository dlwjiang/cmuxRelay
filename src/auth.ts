import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from './config.ts';

export const AUTH_COOKIE_NAME = 'cmux_bridge_session';

export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (with sliding renewal)
const SESSION_RENEW_THRESHOLD_MS = Math.floor(SESSION_TTL_MS / 2);
const MAX_SESSIONS = 64;
const PAIRING_TTL_MS = 2 * 60 * 1000; // 2 minutes (single-use)
const MAX_PAIRING_CODES = 8;
const LOGIN_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const LOGIN_MAX_FAILURES = 10;

export function defaultSessionStatePath(): string {
  return path.join(os.homedir(), '.local', 'state', 'cmux-remote', 'sessions.json');
}

/**
 * One-way fingerprint binding persisted sessions to the active BRIDGE_TOKEN
 * without ever writing the raw token to disk. Rotating BRIDGE_TOKEN automatically
 * invalidates previously persisted sessions on next load.
 */
export function computeTokenFingerprint(bridgeToken: string): string {
  return crypto
    .createHash('sha256')
    .update('cmux-remote-session-v1\0', 'utf8')
    .update(bridgeToken, 'utf8')
    .digest('hex');
}

export interface AuthResult {
  authorized: boolean;
  statusCode?: 401 | 403;
  code?: 'token_required' | 'session_expired' | 'forbidden_user';
  reason?: string;
  identity: string;
  sessionId?: string;
  sessionRenewed?: boolean;
  viaBearer?: boolean;
  tailscaleUser?: string;
}

export interface SessionRecord {
  id: string;
  createdAt: number;
  expiresAt: number;
  tailscaleUser?: string;
}

interface PersistedSessionsFile {
  version: 1;
  tokenFingerprint: string;
  sessions: SessionRecord[];
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();
  private pairingCodes = new Map<string, number>(); // code -> expiresAt
  private loginFailures = new Map<string, { count: number; resetAt: number }>();
  private readonly onInvalidate?: (sessionId: string) => void;
  private readonly statePath: string | null;
  private readonly tokenFingerprint?: string;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options?: {
    onInvalidate?: (sessionId: string) => void;
    statePath?: string | null;
    tokenFingerprint?: string;
  }) {
    this.onInvalidate = options?.onInvalidate;
    this.statePath = options?.statePath ?? null;
    this.tokenFingerprint = options?.tokenFingerprint;
    this.loadFromDiskSync();
  }

  private loadFromDiskSync(): void {
    if (!this.statePath || !this.tokenFingerprint) return;
    try {
      const raw = fsSync.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSessionsFile>;
      if (
        parsed?.version !== 1 ||
        typeof parsed.tokenFingerprint !== 'string' ||
        !safeTokenEquals(parsed.tokenFingerprint, this.tokenFingerprint) ||
        !Array.isArray(parsed.sessions)
      ) {
        return;
      }
      const now = Date.now();
      const valid: SessionRecord[] = [];
      for (const item of parsed.sessions) {
        if (
          item &&
          typeof item.id === 'string' &&
          item.id.length >= 16 &&
          typeof item.createdAt === 'number' &&
          Number.isFinite(item.createdAt) &&
          typeof item.expiresAt === 'number' &&
          Number.isFinite(item.expiresAt) &&
          now <= item.expiresAt
        ) {
          valid.push({
            id: item.id,
            createdAt: item.createdAt,
            expiresAt: item.expiresAt,
            ...(typeof item.tailscaleUser === 'string' && item.tailscaleUser
              ? { tailscaleUser: item.tailscaleUser }
              : {}),
          });
        }
      }
      for (const rec of valid.slice(-MAX_SESSIONS)) {
        this.sessions.set(rec.id, rec);
      }
    } catch {
      // Missing or unreadable session file — start cleanly with empty map
    }
  }

  private persist(): void {
    if (!this.statePath || !this.tokenFingerprint) return;
    const targetPath = this.statePath;
    const payload: PersistedSessionsFile = {
      version: 1,
      tokenFingerprint: this.tokenFingerprint,
      sessions: Array.from(this.sessions.values()),
    };
    const snapshotJson = JSON.stringify(payload, null, 2);
    this.persistChain = this.persistChain
      .then(async () => {
        const dir = path.dirname(targetPath);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto
          .randomBytes(4)
          .toString('hex')}.tmp`;
        await fs.writeFile(tmpPath, snapshotJson, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tmpPath, targetPath);
      })
      .catch(() => {
        // Non-fatal persistence failure; keep in-memory sessions working
      });
  }

  flush(): Promise<void> {
    return this.persistChain;
  }

  create(tailscaleUser?: string): SessionRecord {
    this.prune();
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) {
        this.sessions.delete(oldestKey);
        this.onInvalidate?.(oldestKey);
      }
    }
    const id = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    const record: SessionRecord = {
      id,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      tailscaleUser,
    };
    this.sessions.set(id, record);
    this.persist();
    return record;
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.getWithRenewal(sessionId)?.record;
  }

  getWithRenewal(sessionId: string): { record: SessionRecord; renewed: boolean } | undefined {
    const rec = this.sessions.get(sessionId);
    if (!rec) return undefined;
    const now = Date.now();
    if (now > rec.expiresAt) {
      this.sessions.delete(sessionId);
      this.onInvalidate?.(sessionId);
      this.persist();
      return undefined;
    }
    let renewed = false;
    if (rec.expiresAt - now < SESSION_RENEW_THRESHOLD_MS) {
      rec.expiresAt = now + SESSION_TTL_MS;
      renewed = true;
      this.persist();
    }
    return { record: rec, renewed };
  }

  revoke(sessionId: string): boolean {
    const existed = this.sessions.delete(sessionId);
    if (existed) {
      this.onInvalidate?.(sessionId);
      this.persist();
    }
    return existed;
  }

  clear(options?: { persist?: boolean }): void {
    const ids = Array.from(this.sessions.keys());
    this.sessions.clear();
    this.pairingCodes.clear();
    for (const id of ids) this.onInvalidate?.(id);
    if (options?.persist) {
      this.persist();
    }
  }

  prune(): void {
    const now = Date.now();
    let removedAny = false;
    for (const [id, rec] of this.sessions) {
      if (now > rec.expiresAt) {
        this.sessions.delete(id);
        this.onInvalidate?.(id);
        removedAny = true;
      }
    }
    if (removedAny) {
      this.persist();
    }
    for (const [code, expiresAt] of this.pairingCodes) {
      if (now > expiresAt) {
        this.pairingCodes.delete(code);
      }
    }
  }

  createPairingCode(ttlMs = PAIRING_TTL_MS): { code: string; expiresAt: number } {
    this.prune();
    if (this.pairingCodes.size >= MAX_PAIRING_CODES) {
      const oldest = this.pairingCodes.keys().next().value;
      if (oldest) this.pairingCodes.delete(oldest);
    }
    const code = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + ttlMs;
    this.pairingCodes.set(code, expiresAt);
    return { code, expiresAt };
  }

  consumePairingCode(provided: string): boolean {
    this.prune();
    if (!provided || provided.length > 128) return false;
    let matchedKey: string | undefined;
    for (const key of this.pairingCodes.keys()) {
      if (safeTokenEquals(key, provided)) {
        matchedKey = key;
        break;
      }
    }
    if (!matchedKey) return false;
    const expiresAt = this.pairingCodes.get(matchedKey) ?? 0;
    this.pairingCodes.delete(matchedKey);
    return Date.now() <= expiresAt;
  }

  isLoginRateLimited(key: string): boolean {
    const entry = this.loginFailures.get(key);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
      this.loginFailures.delete(key);
      return false;
    }
    return entry.count >= LOGIN_MAX_FAILURES;
  }

  recordLoginFailure(key: string): void {
    const now = Date.now();
    const entry = this.loginFailures.get(key);
    if (!entry || now > entry.resetAt) {
      this.loginFailures.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  clearLoginFailures(key: string): void {
    this.loginFailures.delete(key);
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isLoopbackPeer(req: http.IncomingMessage): boolean {
  const addr = req.socket?.remoteAddress;
  if (!addr) return true; // Unix domain socket or in-memory test transport
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function isDirectLocalRequest(req: http.IncomingMessage): boolean {
  if (!isLoopbackPeer(req)) return false;
  if (req.headers['tailscale-user-login']) return false;
  if (req.headers['x-forwarded-for']) return false;
  if (req.headers['x-forwarded-host']) return false;
  if (req.headers['x-forwarded-proto']) return false;
  if (req.headers['forwarded']) return false;
  return true;
}

export function isLoopbackHostHeader(req: http.IncomingMessage): boolean {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const hostLower = hostHeader.trim().toLowerCase();
  const hostname = hostLower.startsWith('[')
    ? hostLower.slice(0, hostLower.indexOf(']') + 1)
    : hostLower.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

export function isDirectLocalManagementBearer(
  req: http.IncomingMessage,
  config: AppConfig
): boolean {
  if (!config.bridgeToken) return false;
  if (!isDirectLocalRequest(req)) return false;
  if (!isLoopbackHostHeader(req)) return false;
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length).trim();
  return Boolean(provided && safeTokenEquals(provided, config.bridgeToken));
}

export function extractTrustedTailscaleUser(
  req: http.IncomingMessage,
  config: AppConfig
): string | undefined {
  if (!config.allowTailscaleHeader) return undefined;
  if (!isLoopbackPeer(req)) return undefined;
  const raw = req.headers['tailscale-user-login'];
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim().toLowerCase();
  }
  return undefined;
}

export function checkTailscaleAllowlist(
  req: http.IncomingMessage,
  config: AppConfig
): { allowed: boolean; tailscaleUser?: string; reason?: string } {
  const tailscaleUser = extractTrustedTailscaleUser(req, config);
  if (config.allowedTailscaleUsers.length === 0) {
    return { allowed: true, tailscaleUser };
  }
  if (!tailscaleUser || !config.allowedTailscaleUsers.includes(tailscaleUser)) {
    return {
      allowed: false,
      tailscaleUser,
      reason: 'Tailscale user not permitted by ALLOWED_TAILSCALE_USERS.',
    };
  }
  return { allowed: true, tailscaleUser };
}

export function checkAuth(
  req: http.IncomingMessage,
  config: AppConfig,
  sessions: SessionStore
): AuthResult {
  const peerKey = req.socket?.remoteAddress || 'local';
  const tsCheck = checkTailscaleAllowlist(req, config);
  if (!tsCheck.allowed) {
    return {
      authorized: false,
      statusCode: 403,
      code: 'forbidden_user',
      reason: tsCheck.reason,
      identity: peerKey,
      tailscaleUser: tsCheck.tailscaleUser,
    };
  }

  const identity = tsCheck.tailscaleUser || peerKey;

  if (!config.bridgeToken) {
    if (config.mockMode || config.allowInsecureOpen || config.allowedTailscaleUsers.length > 0) {
      return { authorized: true, identity, tailscaleUser: tsCheck.tailscaleUser };
    }
    return {
      authorized: false,
      statusCode: 401,
      code: 'token_required',
      reason: 'Bridge token is not configured.',
      identity,
      tailscaleUser: tsCheck.tailscaleUser,
    };
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const provided = authHeader.slice('Bearer '.length).trim();
    if (provided && safeTokenEquals(provided, config.bridgeToken)) {
      return {
        authorized: true,
        identity,
        viaBearer: true,
        tailscaleUser: tsCheck.tailscaleUser,
      };
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[AUTH_COOKIE_NAME];
  if (sessionId) {
    const hit = sessions.getWithRenewal(sessionId);
    if (hit) {
      const { record: rec, renewed } = hit;
      if (rec.tailscaleUser && tsCheck.tailscaleUser && rec.tailscaleUser !== tsCheck.tailscaleUser) {
        return {
          authorized: false,
          statusCode: 403,
          code: 'forbidden_user',
          reason: 'Session identity mismatch.',
          identity,
          tailscaleUser: tsCheck.tailscaleUser,
        };
      }
      return {
        authorized: true,
        identity,
        sessionId: rec.id,
        sessionRenewed: renewed,
        tailscaleUser: tsCheck.tailscaleUser,
      };
    }
    return {
      authorized: false,
      statusCode: 401,
      code: 'session_expired',
      reason: 'Session expired. Please sign in again.',
      identity,
      tailscaleUser: tsCheck.tailscaleUser,
    };
  }

  return {
    authorized: false,
    statusCode: 401,
    code: 'token_required',
    reason: 'Valid bridge token or session required.',
    identity,
    tailscaleUser: tsCheck.tailscaleUser,
  };
}

export function isHostAllowed(req: http.IncomingMessage, config: AppConfig): boolean {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const hostLower = hostHeader.trim().toLowerCase();
  const hostname = hostLower.startsWith('[')
    ? hostLower.slice(0, hostLower.indexOf(']') + 1)
    : hostLower.split(':')[0];

  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]') {
    return true;
  }
  if (config.allowTailscaleHeader && hostname.endsWith('.ts.net') && hostname.length > '.ts.net'.length) {
    return true;
  }
  if (config.allowedHosts.includes(hostLower) || config.allowedHosts.includes(hostname)) {
    return true;
  }
  return false;
}

export function isOriginAllowed(req: http.IncomingMessage, viaBearer = false): boolean {
  if (viaBearer) return true;

  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') {
    return false;
  }

  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host.toLowerCase() === host.trim().toLowerCase();
  } catch {
    return false;
  }
}

export function buildSessionCookie(
  sessionId: string,
  req: http.IncomingMessage,
  config: AppConfig
): string {
  let secure = false;
  if (config.cookieSecure === 'true') {
    secure = true;
  } else if (config.cookieSecure === 'auto') {
    const socketEncrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    const trustedProxyHttps =
      isLoopbackPeer(req) && req.headers['x-forwarded-proto'] === 'https';
    secure = socketEncrypted || trustedProxyHttps;
  }

  const attrs = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie(): string {
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
