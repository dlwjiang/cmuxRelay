import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TermPrismModelId } from './types.ts';

export type CookieSecureMode = 'auto' | 'true' | 'false';

export interface AppConfig {
  host: string;
  port: number;
  cmuxBin: string;
  cmuxSocketPath?: string;
  cmuxSocketPassword?: string;
  bridgeToken?: string;
  allowInsecureOpen: boolean;
  allowTailscaleHeader: boolean;
  allowedTailscaleUsers: string[];
  allowedHosts: string[];
  cookieSecure: CookieSecureMode;
  screenPollMs: number;
  screenIdlePollMs: number;
  statePollMs: number;
  maxSseClients: number;
  maxSsePerIdentity: number;
  mockMode: boolean;
  publicDir: string;
  pushStatePath?: string;
  sessionStatePath?: string;
  termprismDir?: string;
  termprismModel: TermPrismModelId;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseCookieSecure(raw: string | undefined): CookieSecureMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return 'true';
  if (normalized === 'false' || normalized === '0') return 'false';
  return 'auto';
}

function parseList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean);
}

function parseTermPrismModel(raw: string | undefined): TermPrismModelId {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'v3-small' || normalized === 'small') return 'v3-small';
  if (normalized === 'v3-tiny' || normalized === 'v3') return 'v3-tiny';
  if (normalized === 'v4-tiny' || normalized === 'v4') return 'v4-tiny';
  if (normalized === 'v5-tiny' || normalized === 'v5' || normalized === 'v5-tiny-agent-ir') return 'v5-tiny';
  return 'v6-tiny';
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port: parsePort(env.PORT, 4380),
    cmuxBin: env.CMUX_BIN?.trim() || '/Applications/cmux.app/Contents/Resources/bin/cmux',
    cmuxSocketPath: env.CMUX_SOCKET_PATH?.trim() || undefined,
    cmuxSocketPassword: env.CMUX_SOCKET_PASSWORD?.trim() || undefined,
    bridgeToken: env.BRIDGE_TOKEN?.trim() || undefined,
    allowInsecureOpen: parseBool(env.ALLOW_INSECURE_OPEN, false),
    allowTailscaleHeader: parseBool(env.ALLOW_TAILSCALE_HEADER, true),
    allowedTailscaleUsers: parseList(env.ALLOWED_TAILSCALE_USERS),
    allowedHosts: parseList(env.ALLOWED_HOSTS),
    cookieSecure: parseCookieSecure(env.COOKIE_SECURE),
    screenPollMs: parsePositiveInt(env.SCREEN_POLL_MS, 350),
    screenIdlePollMs: parsePositiveInt(env.SCREEN_IDLE_POLL_MS, 1100),
    statePollMs: parsePositiveInt(env.STATE_POLL_MS, 3000),
    maxSseClients: parsePositiveInt(env.MAX_SSE_CLIENTS, 16),
    maxSsePerIdentity: parsePositiveInt(env.MAX_SSE_PER_IDENTITY, 6),
    mockMode: parseBool(env.MOCK_MODE, false),
    publicDir: path.resolve(__dirname, '..', 'public'),
    pushStatePath: env.PUSH_STATE_PATH?.trim() || undefined,
    sessionStatePath: env.SESSION_STATE_PATH?.trim() || undefined,
    termprismDir: env.TERMPRISM_DIR?.trim() || undefined,
    termprismModel: parseTermPrismModel(env.TERMPRISM_MODEL),
  };
}

export function validateStartupConfig(config: AppConfig): void {
  if (!config.mockMode && !config.bridgeToken && !config.allowInsecureOpen) {
    throw new Error(
      'Refusing to start unauthenticated in real mode. Set BRIDGE_TOKEN (e.g. `BRIDGE_TOKEN=$(openssl rand -hex 24)`) or explicitly opt in with ALLOW_INSECURE_OPEN=1.'
    );
  }
  if (
    !isLoopbackHost(config.host) &&
    config.allowedTailscaleUsers.length > 0 &&
    !config.bridgeToken
  ) {
    throw new Error(
      'Refusing header-only ALLOWED_TAILSCALE_USERS auth on a non-loopback listener. Bind HOST=127.0.0.1 (for tailscale serve) or also set BRIDGE_TOKEN.'
    );
  }
}
