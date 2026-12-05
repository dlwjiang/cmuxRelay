import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import type { LimiterPriority } from './limiter.ts';
import type { CmuxEventFrame } from './types.ts';

const MAX_WIRE_LINE_BYTES = 2 * 1024 * 1024; // 2 MiB wire cap (accommodates base64-encoded screens)
const MAX_EVENT_WIRE_LINE_BYTES = 128 * 1024;
const CONNECT_TIMEOUT_MS = 2000;
const AUTH_TIMEOUT_MS = 2000;
const DEFAULT_RPC_TIMEOUT_MS = 5000;
const MAX_SOCKET_QUEUE_DEPTH = 64;

export class CmuxSocketAuthError extends Error {
  readonly code: 'bad_password' | 'cmux_only' | 'access_denied';
  constructor(message: string, code: 'bad_password' | 'cmux_only' | 'access_denied') {
    super(message);
    this.name = 'CmuxSocketAuthError';
    this.code = code;
  }
}

export class CmuxSocketUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CmuxSocketUnsupportedError';
  }
}

export class CmuxSocketTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CmuxSocketTransportError';
  }
}

export class CmuxSocketRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CmuxSocketRateLimitError';
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function classifyAuthDenial(
  message: string,
  structuredCode?: string
): 'bad_password' | 'cmux_only' | 'access_denied' | null {
  const code = (structuredCode ?? '').trim().toLowerCase();
  if (code) {
    if (
      code === 'auth_required' ||
      code === 'authentication_required' ||
      code === 'unauthorized' ||
      code === 'bad_password' ||
      code === 'invalid_password' ||
      code === 'password_required' ||
      code === 'auth_failed'
    ) {
      return 'bad_password';
    }
    if (code === 'cmux_only' || code === 'cmuxonly') {
      return 'cmux_only';
    }
    if (code === 'access_denied' || code === 'permission_denied' || code === 'forbidden') {
      return 'access_denied';
    }
  }

  const lower = message.toLowerCase();
  if (
    lower.includes('invalid password') ||
    lower.includes('bad password') ||
    lower.includes('bad_password') ||
    lower.includes('password required') ||
    lower.includes('auth_required') ||
    lower.includes('authentication required') ||
    lower.includes('send auth') ||
    lower.includes('authentication failed') ||
    lower.includes('unauthorized')
  ) {
    return 'bad_password';
  }
  if (
    lower.includes('cmuxonly') ||
    lower.includes('cmux_only') ||
    lower.includes('cmux-only') ||
    lower.includes('outside cmux') ||
    lower.includes('process ancestry') ||
    lower.includes('not inside cmux')
  ) {
    return 'cmux_only';
  }
  if (
    lower.includes('access denied') ||
    lower.includes('access_denied') ||
    lower.includes('permission denied') ||
    lower.includes('forbidden')
  ) {
    return 'access_denied';
  }
  return null;
}

export function parseEventFrameRecord(parsed: Record<string, unknown>): CmuxEventFrame | null {
  const rawType = asString(parsed.type);
  const rawName = asString(parsed.name) ?? asString(parsed.event) ?? rawType;
  if (!rawName) return null;

  const isAck = rawType === 'ack' || rawName === 'ack';
  const isHeartbeat = rawType === 'heartbeat' || rawName === 'heartbeat';

  const payload = asRecord(parsed.payload) ?? asRecord(parsed.data) ?? asRecord(parsed.params);
  const resume = asRecord(parsed.resume) ?? asRecord(payload?.resume);

  const workspaceRef =
    asString(parsed.workspace_ref) ??
    asString(payload?.workspace_ref) ??
    asString(parsed.workspace) ??
    asString(payload?.workspace);
  const workspaceUuid =
    asString(parsed.workspace_id) ??
    asString(payload?.workspace_id) ??
    asString(parsed.workspace_uuid) ??
    asString(payload?.workspace_uuid);
  const surfaceRef =
    asString(parsed.surface_ref) ??
    asString(payload?.surface_ref) ??
    asString(parsed.surface) ??
    asString(payload?.surface);
  const surfaceUuid =
    asString(parsed.surface_id) ??
    asString(payload?.surface_id) ??
    asString(parsed.surface_uuid) ??
    asString(payload?.surface_uuid);

  const seq =
    typeof parsed.seq === 'number'
      ? parsed.seq
      : typeof parsed.latest_seq === 'number'
        ? parsed.latest_seq
        : typeof resume?.latest_seq === 'number'
          ? resume.latest_seq
          : typeof resume?.seq === 'number'
            ? resume.seq
            : undefined;
  const bootId =
    asString(parsed.boot_id) ?? asString(payload?.boot_id) ?? asString(resume?.boot_id);
  const gap =
    parsed.gap === true ||
    parsed.replay_gap === true ||
    parsed.truncated === true ||
    payload?.gap === true ||
    payload?.replay_gap === true ||
    resume?.gap === true ||
    resume?.replay_gap === true ||
    resume?.truncated === true;

  return {
    seq,
    bootId,
    name: rawName,
    category: asString(parsed.category) ?? asString(payload?.category),
    workspaceRef,
    workspaceUuid,
    surfaceRef,
    surfaceUuid,
    gap: gap || undefined,
    isAck: isAck || undefined,
    isHeartbeat: isHeartbeat || undefined,
    receivedAt: new Date().toISOString(),
  };
}

interface PendingLineWaiter {
  resolve: (line: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class LineSocketConnection {
  private socket: net.Socket;
  private decoder = new StringDecoder('utf8');
  private buffer = '';
  private droppingOversized = false;
  private queuedLines: string[] = [];
  private queueOverflowed = false;
  private waiter: PendingLineWaiter | null = null;
  private closed = false;
  private closeError: Error | null = null;
  private readonly maxLineBytes: number;

  constructor(socket: net.Socket, maxLineBytes = MAX_WIRE_LINE_BYTES) {
    this.socket = socket;
    this.maxLineBytes = maxLineBytes;

    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err) => this.onClose(new CmuxSocketTransportError(err.message)));
    socket.on('close', () => this.onClose(new CmuxSocketTransportError('cmux socket closed')));
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  private onData(chunk: Buffer): void {
    const decoded = this.decoder.write(chunk);
    if (this.droppingOversized) {
      const nl = decoded.indexOf('\n');
      if (nl === -1) return;
      this.buffer = decoded.slice(nl + 1);
      this.droppingOversized = false;
    } else {
      this.buffer += decoded;
    }

    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length > this.maxLineBytes) {
        this.failWaiter(
          new CmuxSocketTransportError(`cmux socket line exceeded ${this.maxLineBytes} bytes`)
        );
        this.close();
        return;
      }
      this.deliverLine(line);
      nl = this.buffer.indexOf('\n');
    }

    if (this.buffer.length > this.maxLineBytes) {
      this.buffer = '';
      this.droppingOversized = true;
      this.failWaiter(
        new CmuxSocketTransportError(`cmux socket frame exceeded ${this.maxLineBytes} bytes`)
      );
      this.close();
    }
  }

  private deliverLine(line: string): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(line);
      return;
    }
    if (this.queuedLines.length < 32) {
      this.queuedLines.push(line);
    } else {
      this.queueOverflowed = true;
    }
  }

  private failWaiter(err: Error): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  private onClose(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    this.failWaiter(err);
  }

  async sendAndReadLine(payload: string, timeoutMs: number): Promise<string> {
    if (!this.isOpen) {
      throw this.closeError ?? new CmuxSocketTransportError('cmux socket is not open');
    }
    if (this.waiter) {
      throw new CmuxSocketTransportError('Concurrent read on sequential socket connection');
    }

    const clampedTimeout = Math.max(50, timeoutMs);
    const linePromise = this.nextLine(clampedTimeout);
    this.socket.write(`${payload}\n`, 'utf8', (err) => {
      if (err) {
        this.onClose(new CmuxSocketTransportError(err.message));
      }
    });
    return linePromise;
  }

  nextLine(timeoutMs: number): Promise<string> {
    if (this.queuedLines.length > 0) {
      return Promise.resolve(this.queuedLines.shift()!);
    }
    if (this.closed) {
      return Promise.reject(this.closeError ?? new CmuxSocketTransportError('cmux socket closed'));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter?.resolve === resolve) {
          this.waiter = null;
        }
        this.close();
        reject(new CmuxSocketTransportError(`cmux socket request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.waiter = { resolve, reject, timer };
    });
  }

  detachForStreaming(
    onLine: (line: string) => void,
    onEnd: () => void,
    onOverflow?: () => void
  ): void {
    const hadOverflow = this.queueOverflowed;
    this.queueOverflowed = false;
    // Flush any already buffered lines first
    while (this.queuedLines.length > 0) {
      onLine(this.queuedLines.shift()!);
    }
    if (hadOverflow) {
      onOverflow?.();
    }

    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('close');

    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      this.closed = true;
      onEnd();
    };

    this.socket.on('data', (chunk: Buffer) => {
      const decoded = this.decoder.write(chunk);
      if (this.droppingOversized) {
        const nl = decoded.indexOf('\n');
        if (nl === -1) return;
        this.buffer = decoded.slice(nl + 1);
        this.droppingOversized = false;
      } else {
        this.buffer += decoded;
      }

      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).replace(/\r$/, '').trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line && line.length <= MAX_EVENT_WIRE_LINE_BYTES) {
          onLine(line);
        }
        nl = this.buffer.indexOf('\n');
      }

      if (this.buffer.length > MAX_EVENT_WIRE_LINE_BYTES) {
        this.buffer = '';
        this.droppingOversized = true;
      }
    });
    this.socket.on('error', finish);
    this.socket.on('close', finish);

    if (this.closed || this.socket.destroyed) {
      finish();
    }
  }

  close(): void {
    this.closed = true;
    this.failWaiter(new CmuxSocketTransportError('cmux socket closed'));
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }
}

interface QueuedRpcJob {
  method: string;
  params: Record<string, unknown>;
  priority: LimiterPriority;
  deadlineMs: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface CmuxSocketOptions {
  socketPath?: string;
  password?: string;
  sanitize?: (msg: string) => string;
}

export class CmuxSocketClient {
  private socketPath?: string;
  private readonly password?: string;
  private readonly sanitize: (msg: string) => string;

  private conn: LineSocketConnection | null = null;
  private connEpoch = 0;
  private capabilities: Set<string> | null = null;
  private readonly interactiveQueue: QueuedRpcJob[] = [];
  private readonly backgroundQueue: QueuedRpcJob[] = [];
  private draining = false;
  private nextReqId = 1;
  private disposed = false;
  private readonly pendingAuthConnections = new Set<LineSocketConnection>();
  private readonly activeEventSockets = new Set<LineSocketConnection>();

  // Lightweight metrics
  private metrics = {
    socketConnects: 0,
    socketRequests: 0,
    socketHits: 0,
    socketErrors: 0,
  };

  constructor(options: CmuxSocketOptions) {
    this.socketPath = options.socketPath;
    this.password = options.password;
    this.sanitize = options.sanitize ?? ((m) => m);
  }

  setSocketPath(socketPath: string | undefined): void {
    if (socketPath && socketPath !== this.socketPath) {
      this.socketPath = socketPath;
      this.resetConnection();
    }
  }

  getSocketPath(): string | undefined {
    return this.socketPath;
  }

  getMetrics(): Record<string, number> {
    return { ...this.metrics };
  }

  hasCapability(method: string): boolean {
    if (!this.capabilities) return false;
    return this.capabilities.has(method);
  }

  private resetConnection(): void {
    this.connEpoch += 1;
    if (this.conn) {
      this.conn.close();
      this.conn = null;
    }
    for (const pending of this.pendingAuthConnections) {
      pending.close();
    }
    this.pendingAuthConnections.clear();
    this.capabilities = null;
  }

  private async openAuthenticatedConnection(
    maxLineBytes = MAX_WIRE_LINE_BYTES,
    timeoutMs = CONNECT_TIMEOUT_MS
  ): Promise<LineSocketConnection> {
    if (this.disposed) {
      throw new CmuxSocketTransportError('cmux socket client disposed');
    }
    const targetPath = this.socketPath;
    if (!targetPath) {
      throw new CmuxSocketTransportError('cmux socket path is unknown');
    }

    const connectTimeout = Math.max(100, Math.min(CONNECT_TIMEOUT_MS, timeoutMs));
    const rawSocket = await new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ path: targetPath });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(
          new CmuxSocketTransportError(`cmux socket connect timed out after ${connectTimeout}ms`)
        );
      }, connectTimeout);
      timer.unref?.();

      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CmuxSocketTransportError(this.sanitize(err.message)));
      });
    });

    if (this.disposed) {
      rawSocket.destroy();
      throw new CmuxSocketTransportError('cmux socket client disposed');
    }

    this.metrics.socketConnects += 1;
    const conn = new LineSocketConnection(rawSocket, maxLineBytes);
    this.pendingAuthConnections.add(conn);

    try {
      if (this.password) {
        const authTimeout = Math.max(100, Math.min(AUTH_TIMEOUT_MS, timeoutMs));
        const reply = (await conn.sendAndReadLine(`auth ${this.password}`, authTimeout)).trim();
        // cmux 0.65.2 responds with "OK: Authenticated" (older/test variants may return "OK" or "OK ...")
        if (reply === 'OK' || reply.startsWith('OK ') || reply.startsWith('OK:')) {
          return conn;
        }
        let errText = reply;
        let errCode: string | undefined;
        if (reply.startsWith('{')) {
          try {
            const parsed = asRecord(JSON.parse(reply));
            if (parsed?.ok === true) return conn;
            const errObj = asRecord(parsed?.error);
            errCode = asString(errObj?.code) ?? asString(parsed?.code);
            errText = asString(errObj?.message) ?? asString(parsed?.error) ?? reply;
          } catch {
            // keep raw reply
          }
        }
        const denial = classifyAuthDenial(errText, errCode) ?? 'bad_password';
        throw new CmuxSocketAuthError(
          this.sanitize(errText || 'Socket authentication failed'),
          denial
        );
      }
      return conn;
    } catch (err) {
      conn.close();
      if (err instanceof CmuxSocketAuthError) throw err;
      throw new CmuxSocketTransportError(
        this.sanitize(err instanceof Error ? err.message : String(err))
      );
    } finally {
      this.pendingAuthConnections.delete(conn);
    }
  }

  private async ensureCommandConnection(deadlineMs: number): Promise<LineSocketConnection> {
    if (this.conn?.isOpen && this.capabilities !== null) {
      return this.conn;
    }
    this.resetConnection();
    const myEpoch = this.connEpoch;
    const remainingForConnect = deadlineMs - Date.now();
    if (remainingForConnect <= 0) {
      throw new CmuxSocketTransportError('cmux socket request deadline expired before connect');
    }

    const conn = await this.openAuthenticatedConnection(MAX_WIRE_LINE_BYTES, remainingForConnect);
    if (this.disposed || myEpoch !== this.connEpoch) {
      conn.close();
      throw new CmuxSocketTransportError('cmux socket connection superseded');
    }

    this.pendingAuthConnections.add(conn);
    try {
      const remainingForCap = Math.min(2500, deadlineMs - Date.now());
      if (remainingForCap <= 0) {
        throw new CmuxSocketTransportError('cmux socket request deadline expired before capabilities');
      }
      const capResult = await this.callOnConnection(conn, 'system.capabilities', {}, remainingForCap);
      if (this.disposed || myEpoch !== this.connEpoch) {
        conn.close();
        throw new CmuxSocketTransportError('cmux socket connection superseded');
      }
      const rec = asRecord(capResult);
      const methods = Array.isArray(rec?.methods)
        ? rec.methods.filter((m): m is string => typeof m === 'string')
        : [];
      this.capabilities = new Set(methods);
      this.conn = conn;
      return conn;
    } catch (err) {
      conn.close();
      if (err instanceof CmuxSocketAuthError) {
        throw err;
      }
      throw err instanceof Error ? err : new CmuxSocketTransportError(String(err));
    } finally {
      this.pendingAuthConnections.delete(conn);
    }
  }

  private throwFromEnvelopeError(
    method: string,
    parsed: Record<string, unknown>,
    rawTrimmed: string
  ): never {
    const errObj = asRecord(parsed.error);
    const errCode = asString(errObj?.code) ?? asString(parsed.code) ?? '';
    const errMsg =
      asString(errObj?.message) ??
      asString(parsed.error) ??
      asString(parsed.message) ??
      `${method} failed`;
    const denial = classifyAuthDenial(`${errCode} ${errMsg} ${rawTrimmed}`, errCode);
    if (denial) {
      throw new CmuxSocketAuthError(this.sanitize(errMsg), denial);
    }
    const lowerCode = errCode.toLowerCase();
    const lowerMsg = errMsg.toLowerCase();
    if (
      lowerCode.includes('unknown_method') ||
      lowerCode.includes('method_not_found') ||
      lowerCode.includes('unsupported') ||
      lowerMsg.includes('unknown method') ||
      lowerMsg.includes('not supported')
    ) {
      throw new CmuxSocketUnsupportedError(this.sanitize(errMsg));
    }
    if (
      lowerCode.includes('rate_limit') ||
      lowerCode.includes('too_many') ||
      lowerMsg.includes('rate limit')
    ) {
      throw new CmuxSocketRateLimitError(this.sanitize(errMsg));
    }
    throw new Error(this.sanitize(errMsg));
  }

  private async callOnConnection(
    conn: LineSocketConnection,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const id = `r${this.nextReqId++}`;
    const line = JSON.stringify({ id, method, params });
    const rawReply = await conn.sendAndReadLine(line, timeoutMs);
    const trimmed = rawReply.trim();
    if (!trimmed) {
      throw new CmuxSocketTransportError(`Empty socket reply for ${method}`);
    }

    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = asRecord(JSON.parse(trimmed));
    } catch {
      const denial = classifyAuthDenial(trimmed);
      if (denial) {
        throw new CmuxSocketAuthError(this.sanitize(trimmed), denial);
      }
      throw new CmuxSocketTransportError(`Invalid JSON reply for ${method}`);
    }

    if (!parsed) {
      throw new CmuxSocketTransportError(`Non-object JSON reply for ${method}`);
    }

    if (parsed.ok === false || parsed.error !== undefined || parsed.type === 'error') {
      this.throwFromEnvelopeError(method, parsed, trimmed);
    }

    // Validate response correlation ID and success envelope for ordinary JSON-RPC v2 calls
    if (parsed.id !== undefined && String(parsed.id) !== id) {
      throw new CmuxSocketTransportError(
        `Mismatched socket reply id for ${method}: expected ${id}, got ${String(parsed.id)}`
      );
    }
    if (parsed.ok !== true) {
      throw new CmuxSocketTransportError(`Malformed socket reply for ${method}: missing ok=true`);
    }

    return parsed.result;
  }

  private pumpQueue(): void {
    if (this.draining) return;
    this.draining = true;

    const runLoop = async () => {
      try {
        while (this.interactiveQueue.length > 0 || this.backgroundQueue.length > 0) {
          const job =
            this.interactiveQueue.length > 0
              ? this.interactiveQueue.shift()!
              : this.backgroundQueue.shift()!;

          if (this.disposed) {
            job.reject(new CmuxSocketTransportError('cmux socket client disposed'));
            continue;
          }

          const remaining = job.deadlineMs - Date.now();
          if (remaining <= 0) {
            this.metrics.socketErrors += 1;
            job.reject(
              new CmuxSocketTransportError(
                `cmux socket request ${job.method} expired in queue before dispatch`
              )
            );
            continue;
          }

          this.metrics.socketRequests += 1;
          try {
            const conn = await this.ensureCommandConnection(job.deadlineMs);
            if (this.capabilities && this.capabilities.size > 0 && !this.capabilities.has(job.method)) {
              throw new CmuxSocketUnsupportedError(
                `Method ${job.method} not advertised by cmux socket`
              );
            }
            const callTimeout = job.deadlineMs - Date.now();
            if (callTimeout <= 0) {
              throw new CmuxSocketTransportError(
                `cmux socket request ${job.method} deadline expired before send`
              );
            }
            const result = await this.callOnConnection(conn, job.method, job.params, callTimeout);
            this.metrics.socketHits += 1;
            job.resolve(result);
          } catch (err) {
            this.metrics.socketErrors += 1;
            if (err instanceof CmuxSocketTransportError) {
              this.resetConnection();
            }
            job.reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      } finally {
        this.draining = false;
        if (this.interactiveQueue.length > 0 || this.backgroundQueue.length > 0) {
          this.pumpQueue();
        }
      }
    };

    void runLoop();
  }

  /**
   * Call a read-only v2 JSON-RPC method over the persistent Unix socket.
   * Interactive calls preempt queued background probes and enforce end-to-end deadlines.
   */
  callRead<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    priority: LimiterPriority = 'interactive'
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new CmuxSocketTransportError('cmux socket client disposed'));
    }

    const totalQueued = this.interactiveQueue.length + this.backgroundQueue.length;
    if (totalQueued >= MAX_SOCKET_QUEUE_DEPTH) {
      if (priority === 'interactive' && this.backgroundQueue.length > 0) {
        // Shed oldest background waiter to preserve interactive responsiveness
        const shed = this.backgroundQueue.shift();
        shed?.reject(new CmuxSocketTransportError('cmux socket background queue saturated'));
      } else {
        return Promise.reject(new CmuxSocketTransportError('cmux socket queue full'));
      }
    }

    return new Promise<T>((resolve, reject) => {
      const job: QueuedRpcJob = {
        method,
        params,
        priority,
        deadlineMs: Date.now() + Math.max(100, timeoutMs),
        resolve: (value) => resolve(value as T),
        reject,
      };
      if (priority === 'interactive') {
        this.interactiveQueue.push(job);
      } else {
        this.backgroundQueue.push(job);
      }
      this.pumpQueue();
    });
  }

  /**
   * Open a dedicated Unix socket connection for `events.stream`.
   * Resolves with a stop() handle once subscribed, or rejects if unsupported/unavailable.
   */
  async subscribeEvents(
    options: { afterSeq?: number },
    onEvent: (frame: CmuxEventFrame) => void,
    onDisconnect: () => void
  ): Promise<() => void> {
    const conn = await this.openAuthenticatedConnection(MAX_EVENT_WIRE_LINE_BYTES);
    this.pendingAuthConnections.add(conn);
    try {
      const capResult = await this.callOnConnection(conn, 'system.capabilities', {}, 2500);
      const rec = asRecord(capResult);
      const methods = Array.isArray(rec?.methods)
        ? rec.methods.filter((m): m is string => typeof m === 'string')
        : [];
      if (methods.length > 0 && !methods.includes('events.stream')) {
        conn.close();
        throw new CmuxSocketUnsupportedError('events.stream not advertised by cmux socket');
      }

      const params: Record<string, unknown> = {
        include_heartbeat: false,
      };
      if (typeof options.afterSeq === 'number' && options.afterSeq >= 0) {
        params.after_seq = options.afterSeq;
      }

      // Dedicated events.stream handshake: cmux 0.65.2 responds with top-level
      // {"type":"ack","boot_id":...,"resume":{"gap":...}} (not necessarily {ok:true,result:...}).
      const reqId = `e${this.nextReqId++}`;
      const rawAck = (
        await conn.sendAndReadLine(
          JSON.stringify({ id: reqId, method: 'events.stream', params }),
          3000
        )
      ).trim();

      if (!rawAck) {
        throw new CmuxSocketTransportError('Empty events.stream handshake reply');
      }

      let ackParsed: Record<string, unknown> | undefined;
      try {
        ackParsed = asRecord(JSON.parse(rawAck));
      } catch {
        const denial = classifyAuthDenial(rawAck);
        if (denial) {
          throw new CmuxSocketAuthError(this.sanitize(rawAck), denial);
        }
        throw new CmuxSocketTransportError('Invalid JSON in events.stream handshake');
      }

      if (!ackParsed) {
        throw new CmuxSocketTransportError('Non-object JSON in events.stream handshake');
      }

      if (ackParsed.ok === false || ackParsed.error !== undefined || ackParsed.type === 'error') {
        this.throwFromEnvelopeError('events.stream', ackParsed, rawAck);
      }

      if (ackParsed.type === 'ack') {
        const ackFrame = parseEventFrameRecord(ackParsed);
        if (ackFrame) onEvent(ackFrame);
      } else if (ackParsed.ok === true) {
        const resRec = asRecord(ackParsed.result);
        if (resRec) {
          const ackFrame = parseEventFrameRecord({ ...resRec, type: 'ack', name: 'ack' });
          if (ackFrame) onEvent(ackFrame);
        }
      } else {
        throw new CmuxSocketTransportError('Unexpected events.stream handshake envelope');
      }

      this.pendingAuthConnections.delete(conn);
      if (this.disposed) {
        conn.close();
        throw new CmuxSocketTransportError('cmux socket client disposed');
      }

      this.activeEventSockets.add(conn);
      let stopped = false;

      conn.detachForStreaming(
        (line) => {
          if (stopped) return;
          try {
            const parsed = asRecord(JSON.parse(line));
            if (!parsed) return;
            const frame = parseEventFrameRecord(parsed);
            if (frame && !frame.isHeartbeat) {
              onEvent(frame);
            }
          } catch {
            // ignore non-JSON diagnostic lines
          }
        },
        () => {
          this.activeEventSockets.delete(conn);
          if (!stopped) onDisconnect();
        },
        () => {
          if (stopped) return;
          // Synthetic gap frame when handoff queue overflowed so caches invalidate cleanly
          onEvent({
            name: 'gap',
            gap: true,
            receivedAt: new Date().toISOString(),
          });
        }
      );

      return () => {
        stopped = true;
        this.activeEventSockets.delete(conn);
        conn.close();
      };
    } catch (err) {
      this.pendingAuthConnections.delete(conn);
      conn.close();
      throw err;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.resetConnection();
    const cancelAll = (queue: QueuedRpcJob[]) => {
      while (queue.length > 0) {
        const job = queue.shift()!;
        job.reject(new CmuxSocketTransportError('cmux socket client disposed'));
      }
    };
    cancelAll(this.interactiveQueue);
    cancelAll(this.backgroundQueue);
    for (const sock of this.activeEventSockets) {
      sock.close();
    }
    this.activeEventSockets.clear();
  }
}
