const $ = (id) => document.getElementById(id);

const UI_VERSION = 'v48';
const VALID_THEMES = ['light', 'dark'];
const VALID_RENDER_MODES = ['classic', 'prism'];
const THEME_COLORS = {
  light: '#f5f7fb',
  dark: '#0b0f17',
};

const HIGHLIGHT_CACHE_MAX = 1500;
const highlightLineCache = new Map();
const SURFACE_SCREEN_CACHE_MAX = 24;
const surfaceScreenCache = new Map();
const SURFACE_PRISM_CACHE_MAX = 24;
const surfacePrismCache = new Map();
const prismDetailsState = new Map();
const prismToolExpandState = new Set();
const SNAPSHOT_CACHE_KEY = 'cmux_last_snapshot_v1';
const TAB_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
const SSE_CONNECT_TIMEOUT_STEPS_MS = [8000, 12000, 15000];
const SSE_READY_AFTER_OPEN_TIMEOUT_MS = 8000;
const SSE_LIVENESS_MIN_MS = 35000;
const HEALTH_PROBE_TIMEOUT_MS = 8000;
const SELECT_REQUEST_TIMEOUT_MS = 8000;
const VISIBILITY_DISCONNECT_GRACE_MS = 4000;
const QUICK_RESUME_LIVENESS_MS = 2500;
const SELECT_SSE_VERIFY_MS = 2500;

const TERMINAL_LOADING_QUIPS = [
  'Tuning into the PTY…',
  'Checking what the agent is cooking…',
  'Unrolling the scrollback…',
  'Peeking over the agent’s shoulder…',
  'Eavesdropping on stdout…',
  'Warming up the phosphor…',
  'Fetching fresh bytes from your Mac…',
  'Reticulating terminal splines…',
  'Catching up with the cursor…',
  'Syncing live thoughts…',
];
const LOADING_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const appState = {
  snapshot: null,
  notificationsByWorkspace: new Map(),
  lastRenderedRevision: null,
  rosterDirty: false,
  lastSyncAt: null,
  authRequired: false,
  searchQuery: '',
  selectedWorkspace: null,
  selectedSurface: null,
  selectionGen: 0,
  sseGen: 0,
  sseClientId: null,
  lastSseClientId: null,
  sseConnectTimer: null,
  sseLivenessTimer: null,
  sseHeartbeatMs: null,
  visibilityHideTimer: null,
  hiddenSinceAt: null,
  quickResumeTimer: null,
  selectSseVerifyTimer: null,
  reconnectAttempt: 0,
  bridgeVersion: null,
  bridgeVersionObserved: false,
  bridgeEpoch: null,
  selectAbortController: null,
  screenConfirmedFor: null,
  lastScreenRev: 0,
  caffeinateSupported: false,
  caffeinateActive: false,
  caffeinateBusy: false,
  pushSupported: false,
  pushActive: false,
  pushBusy: false,
  pushEndpoint: null,
  pushSyncedServer: false,
  lastSyncedBadge: null,
  pendingOpenTarget: null,
  sendingPrompt: false,
  sendingAction: null,
  refreshBusy: false,
  markAllBusy: false,
  newWsBusy: false,
  authBusy: false,
  logoutBusy: false,
  screenText: '',
  terminalLines: [],
  renderedTerminalLines: [],
  terminalLineMeta: [],
  terminalShowingPlaceholder: false,
  dockedHiddenNodes: [],
  lastDockedStatusHtml: '',
  pendingTerminalDirty: false,
  pendingTerminalFullSync: false,
  terminalRafId: null,
  loadingQuipTimer: null,
  loadingSpinnerTimer: null,
  screenLoadRetryTimer: null,
  terminalWaveRafId: null,
  terminalWaveEntries: null,
  consecutiveScreenErrors: 0,
  draftsBySurface: new Map(),
  screenFetchedAt: null,
  pinnedBottom: true,
  lastSurfaceStripSig: '',
  termFontSize: Number(localStorage.getItem('cmux_term_font') || 11.5),
  lastAppliedTermFontSize: null,
  fontHudTimer: null,
  theme: VALID_THEMES.includes(localStorage.getItem('cmux_theme'))
    ? localStorage.getItem('cmux_theme')
    : 'light',
  renderMode: VALID_RENDER_MODES.includes(localStorage.getItem('cmux_render_mode'))
    ? localStorage.getItem('cmux_render_mode')
    : 'classic',
  termprismStatus: null,
  prismBusy: false,
  prismParseAbortController: null,
  lastPrismRev: 0,
  lastPrismSurface: null,
  lastPrismHash: null,
  prismShowingPlaceholder: false,
  eventSource: null,
  reconnectTimer: null,
  healthProbeInFlight: false,
  healthProbeAbortController: null,
  toastTimer: null,
  resyncInFlight: false,
  connectionStatus: 'idle',
  connectionText: 'Connecting',
  connectionRendered: false,
};

const CONN_LOG_MAX = 32;
const connTelem = {
  phase: 'idle',
  phaseSince: Date.now(),
  attempt: 0,
  connectStartedAt: null,
  connectTimeoutAt: null,
  openedAt: null,
  readyAt: null,
  lastReadyMs: null,
  lastPingAt: null,
  lastHealthStatus: null,
  lastHealthMs: null,
  nextRetryAt: null,
  lastReason: '',
  events: [],
  tickTimer: null,
  manualProbeInFlight: false,
};

const els = {
  app: $('app'),
  authOverlay: $('auth-overlay'),
  authForm: $('auth-form'),
  authTokenInput: $('auth-token-input'),
  authError: $('auth-error'),
  authSubmitBtn: $('auth-submit-btn'),
  newWsOverlay: $('new-ws-overlay'),
  newWsForm: $('new-ws-form'),
  wsNameInput: $('ws-name-input'),
  wsCwdInput: $('ws-cwd-input'),
  wsCwdUpBtn: $('ws-cwd-up-btn'),
  wsCwdHelper: $('ws-cwd-helper'),
  wsCwdBases: $('ws-cwd-bases'),
  wsCwdSuggestions: $('ws-cwd-suggestions'),
  wsCmdInput: $('ws-cmd-input'),
  newWsError: $('new-ws-error'),
  newWsSubmitBtn: $('new-ws-submit-btn'),
  connDiagOverlay: $('conn-diag-overlay'),
  connDiagDot: $('conn-diag-dot'),
  connDiagSub: $('conn-diag-sub'),
  connDiagGrid: $('conn-diag-grid'),
  connDiagCount: $('conn-diag-count'),
  connDiagLog: $('conn-diag-log'),
  closeConnDiag: $('close-conn-diag'),
  connDiagProbeBtn: $('conn-diag-probe-btn'),
  connDiagCopyBtn: $('conn-diag-copy-btn'),
  connDiagRetryBtn: $('conn-diag-retry-btn'),

  deckView: $('deck-view'),
  deckScroll: $('deck-scroll'),
  deckPtr: $('deck-ptr'),
  deckLoading: $('deck-loading'),
  deckLoadingText: $('deck-loading-text'),
  deckVersion: $('deck-version'),
  authVersion: $('auth-version'),
  surfaceView: $('surface-view'),
  pushToggleBtn: $('push-toggle-btn'),
  awakeToggleBtn: $('awake-toggle-btn'),
  themeToggleBtn: $('theme-toggle-btn'),
  themeIcon: $('theme-icon'),
  refreshBtn: $('refresh-btn'),
  logoutBtn: $('logout-btn'),
  brandConnDot: $('brand-conn-dot'),
  connPill: $('conn-pill'),
  connText: $('conn-text'),
  teamSummary: $('team-summary'),
  telemSync: $('telem-sync'),
  forbiddenBanner: $('forbidden-banner'),
  healthBanner: $('health-banner'),
  teamSearch: $('team-search'),

  attentionSection: $('attention-section'),
  attentionCount: $('attention-count'),
  attentionList: $('attention-list'),
  markAllReadBtn: $('mark-all-read-btn'),
  workingSection: $('working-section'),
  workingCount: $('working-count'),
  workingList: $('working-list'),
  readySection: $('ready-section'),
  readyCount: $('ready-count'),
  readyList: $('ready-list'),
  emptyTeam: $('empty-team'),

  detailStatusDot: $('detail-status-dot'),
  detailTitle: $('detail-title'),
  detailSubtitle: $('detail-subtitle'),
  detailConnPill: $('detail-conn-pill'),
  detailConnText: $('detail-conn-text'),
  surfaceStrip: $('surface-strip'),
  surfaceWarningBanner: $('surface-warning-banner'),
  rawKeysStrip: document.querySelector('.raw-keys-strip'),
  renderModeToggle: $('render-mode-toggle'),
  prismModeSpinner: $('prism-mode-spinner'),

  terminalPtr: $('terminal-ptr'),
  terminalPtrBottom: $('terminal-ptr-bottom'),
  fontHud: $('font-hud'),
  terminalScroll: $('terminal-scroll'),
  terminalOutput: $('terminal-output'),
  prismOutput: $('prism-output'),
  jumpBottomBtn: $('jump-bottom-btn'),

  composerStatus: $('composer-status'),
  composerStatusText: $('composer-status-text'),
  composerForm: $('composer-form'),
  promptInput: $('prompt-input'),
  sendBtn: $('send-btn'),
  terminalStatusbarDock: $('terminal-statusbar-dock'),
  toast: $('toast'),
};

const keyButtons = Array.from(document.querySelectorAll('.key-btn'));
const rosterCardCache = new Map();
const rosterRowCache = new Map();

function applyTheme(theme) {
  const safe = VALID_THEMES.includes(theme) ? theme : 'light';
  const bgColor = THEME_COLORS[safe];
  appState.theme = safe;
  document.documentElement.setAttribute('data-theme', safe);
  document.documentElement.style.backgroundColor = bgColor;
  if (document.body) {
    document.body.style.backgroundColor = bgColor;
  }
  localStorage.setItem('cmux_theme', safe);
  if (els.themeIcon) {
    els.themeIcon.textContent = safe === 'dark' ? '☀' : '☾';
  }
  // Recreate meta[name="theme-color"] so iOS Safari/PWA repaints the top status bar immediately.
  const oldMeta = document.querySelector('meta[name="theme-color"]');
  if (oldMeta) oldMeta.remove();
  const nextMeta = document.createElement('meta');
  nextMeta.setAttribute('name', 'theme-color');
  nextMeta.setAttribute('content', bgColor);
  document.head.appendChild(nextMeta);
}

function applyTermFontSizeToElement(sizePx) {
  if (appState.lastAppliedTermFontSize === sizePx) return;
  appState.lastAppliedTermFontSize = sizePx;
  const val = `${sizePx}px`;
  if (els.terminalScroll) {
    els.terminalScroll.style.setProperty('--term-font-size', val);
  }
  if (els.terminalOutput) {
    els.terminalOutput.style.setProperty('--term-font-size', val);
  }
  if (els.prismOutput) {
    els.prismOutput.style.setProperty('--term-font-size', val);
  }
}

applyTheme(appState.theme);
applyTermFontSizeToElement(appState.termFontSize);

let swRegistrationPromise = null;
let lastSwUpdateCheckAt = 0;

function checkForSwUpdate({ force = false } = {}) {
  if (!('serviceWorker' in navigator) || !swRegistrationPromise) return;
  const now = Date.now();
  if (!force && now - lastSwUpdateCheckAt < 60_000) return;
  lastSwUpdateCheckAt = now;
  swRegistrationPromise
    .then((reg) => {
      if (!reg) return;
      if (reg.waiting) {
        try {
          reg.waiting.postMessage({ type: 'relay_skip_waiting' });
        } catch {
          // ignore
        }
      }
      return reg.update().catch(() => {});
    })
    .catch(() => {});
}

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading) return;
    swReloading = true;
    window.location.replace(`/?_v=${encodeURIComponent(appState.bridgeVersion || String(Date.now()))}`);
  });
  navigator.serviceWorker.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || msg.type !== 'relay_open_target') return;
    if (msg.workspace || msg.surface) {
      appState.pendingOpenTarget = {
        workspace: msg.workspace || null,
        surface: msg.surface || null,
      };
      if (appState.snapshot) {
        openPendingTargetIfReady(appState.snapshot);
      }
    }
  });
  swRegistrationPromise = navigator.serviceWorker
    .register('/sw.js', { updateViaCache: 'none' })
    .catch(() => null);
}

function saveCachedSnapshot(snapshot) {
  try {
    if (!snapshot || !snapshot.health?.cmuxReachable) return;
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // ignore storage quota errors
  }
}

function loadCachedSnapshot() {
  try {
    const raw = localStorage.getItem(SNAPSHOT_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.workspaces)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clearCachedSnapshot() {
  try {
    localStorage.removeItem(SNAPSHOT_CACHE_KEY);
  } catch {
    // ignore
  }
}

function showToast(message, tone = 'info') {
  els.toast.textContent = message;
  els.toast.classList.toggle('toast-warn', tone === 'warn');
  els.toast.classList.remove('hidden');
  clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, tone === 'warn' ? 3200 : 2500);
}

function isSessionLive() {
  return appState.connectionStatus === 'ok' && appState.connectionText === 'Live';
}

function isConnectionBreathing(status, text) {
  if (status === 'ok' && text === 'Live') return false;
  if (status === 'warn') return true;
  if (status === 'idle') {
    return text !== 'Locked' && text !== 'Paused' && text !== 'Offline';
  }
  return false;
}

function formatConnTs(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const tenth = Math.floor(d.getMilliseconds() / 100);
  return `${hh}:${mm}:${ss}.${tenth}`;
}

function formatDurationShort(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function isConnDiagOpen() {
  return Boolean(els.connDiagOverlay && !els.connDiagOverlay.classList.contains('hidden'));
}

function recordConnEvent(tag, msg, tone = 'info') {
  connTelem.events.push({ ts: Date.now(), tag, msg, tone });
  if (connTelem.events.length > CONN_LOG_MAX) {
    connTelem.events.splice(0, connTelem.events.length - CONN_LOG_MAX);
  }
  if (isConnDiagOpen()) {
    renderConnDiagModal();
  }
}

function getConnPillLabel() {
  const now = Date.now();
  const elapsedSec = Math.max(0, Math.floor((now - connTelem.phaseSince) / 1000));
  switch (connTelem.phase) {
    case 'opening': {
      const n = Math.max(1, connTelem.attempt);
      if (n <= 1) return elapsedSec >= 1 ? `Connecting ${elapsedSec}s` : 'Connecting';
      return elapsedSec >= 1 ? `Try #${n} · ${elapsedSec}s` : `Try #${n}`;
    }
    case 'open_wait_ready':
      return elapsedSec >= 1 ? `Opened ${elapsedSec}s` : 'Opened';
    case 'probing':
      return elapsedSec >= 1 ? `Checking ${elapsedSec}s` : 'Checking';
    case 'backoff': {
      const remSec = connTelem.nextRetryAt
        ? Math.max(1, Math.ceil((connTelem.nextRetryAt - now) / 1000))
        : 1;
      return `Retry ${remSec}s`;
    }
    case 'syncing':
      return 'Syncing';
    case 'offline':
      return 'Offline';
    case 'live':
      return 'Live';
    case 'paused':
      return 'Paused';
    case 'locked':
      return 'Locked';
    case 'forbidden':
      return 'Forbidden';
    case 'stale':
      return 'Stale';
    default:
      return appState.connectionText || 'Connecting';
  }
}

function getConnDetailLine(includeReason = true) {
  const now = Date.now();
  const elapsedSec = Math.max(0, Math.floor((now - connTelem.phaseSince) / 1000));
  const reasonSuffix = includeReason && connTelem.lastReason ? ` · ${connTelem.lastReason}` : '';
  switch (connTelem.phase) {
    case 'opening': {
      const n = Math.max(1, connTelem.attempt);
      const t = elapsedSec >= 1 ? ` (${elapsedSec}s)` : '';
      return n <= 1
        ? `Connecting to Mac${t}…`
        : `Opening stream #${n}${t}${reasonSuffix}`;
    }
    case 'open_wait_ready':
      return `HTTP 200 opened — waiting for ready (${elapsedSec}s)…`;
    case 'probing':
      return `Checking /api/health (${elapsedSec}s)…${reasonSuffix}`;
    case 'backoff': {
      const remSec = connTelem.nextRetryAt
        ? Math.max(1, Math.ceil((connTelem.nextRetryAt - now) / 1000))
        : 1;
      return `Retrying in ${remSec}s (#${connTelem.attempt + 1})${reasonSuffix}`;
    }
    case 'syncing':
      return connTelem.lastReadyMs !== null
        ? `Connected (${connTelem.lastReadyMs}ms) — syncing state…`
        : 'Syncing live state…';
    case 'offline':
      return 'Device offline — waiting for network…';
    case 'locked':
      return 'Session locked — sign in to continue';
    case 'forbidden':
      return 'Access denied by Tailscale allowlist';
    case 'stale':
      return 'Bridge reachable, cmux stale — waiting for Live sync…';
    case 'paused':
      return 'Paused while in background';
    default:
      return '';
  }
}

function syncConnTelemTicker() {
  const activePhase =
    connTelem.phase === 'opening' ||
    connTelem.phase === 'open_wait_ready' ||
    connTelem.phase === 'probing' ||
    connTelem.phase === 'backoff' ||
    connTelem.phase === 'syncing';
  const needTicker = !document.hidden && (activePhase || isConnDiagOpen());
  if (needTicker && !connTelem.tickTimer) {
    connTelem.tickTimer = setInterval(() => {
      if (document.hidden && !isConnDiagOpen()) {
        syncConnTelemTicker();
        return;
      }
      refreshConnTelemetryUI();
    }, 500);
  } else if (!needTicker && connTelem.tickTimer) {
    clearInterval(connTelem.tickTimer);
    connTelem.tickTimer = null;
  }
}

function refreshConnTelemetryUI() {
  const phase = connTelem.phase;
  if (phase === 'opening') {
    const tone = connTelem.attempt > 1 ? 'warn' : 'idle';
    setConnection(tone, getConnPillLabel());
  } else if (phase === 'open_wait_ready' || phase === 'syncing') {
    setConnection('idle', getConnPillLabel());
  } else if (phase === 'probing' || phase === 'backoff') {
    setConnection('warn', getConnPillLabel());
  } else if (phase === 'offline') {
    setConnection('error', 'Offline');
  }

  if (!appState.snapshot && els.deckLoading && els.deckLoadingText) {
    const line = getConnDetailLine();
    if (line) els.deckLoadingText.textContent = line;
  }
  if (appState.selectedSurface && !isSessionLive()) {
    syncControlLockState();
  }
  if (isConnDiagOpen()) {
    renderConnDiagModal();
  }
}

function setConnPhase(phase, opts = {}) {
  connTelem.phase = phase;
  connTelem.phaseSince = Date.now();
  if (opts.reason !== undefined) connTelem.lastReason = opts.reason;
  if (opts.nextRetryAt !== undefined) connTelem.nextRetryAt = opts.nextRetryAt;
  if (opts.connectTimeoutAt !== undefined) connTelem.connectTimeoutAt = opts.connectTimeoutAt;
  syncConnTelemTicker();
  refreshConnTelemetryUI();
}

function renderConnDiagModal() {
  if (!isConnDiagOpen()) return;
  const now = Date.now();
  if (els.connDiagDot) {
    els.connDiagDot.className = `dot dot-${appState.connectionStatus}`;
  }
  if (els.connDiagSub) {
    const elapsedMs = Math.max(0, now - connTelem.phaseSince);
    const elapsedSec = Math.floor(elapsedMs / 1000);
    const liveElapsed = elapsedMs >= 1000 ? formatDurationShort(elapsedMs) : '0s';
    const pingText = connTelem.lastPingAt
      ? ` · last ping ${Math.max(0, Math.floor((now - connTelem.lastPingAt) / 1000))}s ago`
      : '';
    if (isSessionLive()) {
      els.connDiagSub.textContent = `Live for ${liveElapsed}${pingText}`;
    } else {
      const pill = getConnPillLabel();
      els.connDiagSub.textContent = /\d+s$/.test(pill) ? pill : `${pill} · ${elapsedSec}s`;
    }
  }

  const net = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const netType = net?.effectiveType || net?.type || '';
  const netPrefix = `${navigator.onLine ? 'Online' : 'Offline'}${netType ? ` (${netType})` : ''}`;
  const netHtml = `${escapeHtml(netPrefix)} · <span class="conn-diag-host">${escapeHtml(window.location.host)}</span>`;
  const hbLabel = appState.sseHeartbeatMs
    ? connTelem.lastPingAt
      ? `${Math.max(0, Math.floor((now - connTelem.lastPingAt) / 1000))}s ago (every ${Math.round(appState.sseHeartbeatMs / 1000)}s)`
      : `waiting (every ${Math.round(appState.sseHeartbeatMs / 1000)}s)`
    : '—';
  const healthLabel = connTelem.lastHealthStatus
    ? `${connTelem.lastHealthStatus}${connTelem.lastHealthMs !== null ? ` (${connTelem.lastHealthMs}ms)` : ''}`
    : '—';
  const phaseDetail = getConnDetailLine(false) || (isSessionLive() ? 'Connected & receiving live events' : connTelem.phase);
  const streamLabel = [
    appState.sseClientId ? `id=${appState.sseClientId.slice(0, 8)}` : 'no stream',
    `tab=${TAB_ID.slice(0, 6)}`,
    appState.bridgeVersion || UI_VERSION,
  ].join(' · ');

  const rows = [
    {
      k: 'Status',
      v: phaseDetail,
      cls: isSessionLive() ? 'is-ok' : appState.connectionStatus === 'error' ? 'is-err' : appState.connectionStatus === 'warn' ? 'is-warn' : '',
    },
    {
      k: 'Last issue',
      v: connTelem.lastReason || 'None',
      cls: connTelem.lastReason ? 'is-warn' : '',
    },
    {
      k: 'Last handshake',
      v: connTelem.lastReadyMs !== null ? `${connTelem.lastReadyMs}ms` : '—',
      cls: '',
    },
    {
      k: 'Health probe',
      v: healthLabel,
      cls: '',
    },
    {
      k: 'Heartbeat',
      v: hbLabel,
      cls: '',
    },
    {
      k: 'Network',
      html: netHtml,
      cls: navigator.onLine ? '' : 'is-err',
    },
    {
      k: 'Stream',
      v: streamLabel,
      cls: '',
    },
  ];

  if (els.connDiagGrid) {
    els.connDiagGrid.innerHTML = rows
      .map(
        (r) =>
          `<div class="conn-diag-row"><span class="conn-diag-k">${escapeHtml(r.k)}</span><span class="conn-diag-v${r.cls ? ` ${r.cls}` : ''}">${r.html !== undefined ? r.html : escapeHtml(r.v)}</span></div>`
      )
      .join('');
  }

  if (els.connDiagCount) {
    els.connDiagCount.textContent = String(connTelem.events.length);
  }
  if (els.connDiagLog) {
    if (connTelem.events.length === 0) {
      els.connDiagLog.innerHTML = '<div class="muted">No events recorded yet.</div>';
    } else {
      const items = [...connTelem.events].reverse();
      els.connDiagLog.innerHTML = items
        .map((ev) => {
          const toneCls =
            ev.tone === 'ok' ? ' is-ok' : ev.tone === 'warn' ? ' is-warn' : ev.tone === 'err' ? ' is-err' : '';
          return `<div class="conn-diag-entry"><span class="conn-diag-ts">${escapeHtml(formatConnTs(ev.ts))}</span><span class="conn-diag-tag${toneCls}">${escapeHtml(ev.tag)}</span><span class="conn-diag-msg">${escapeHtml(ev.msg)}</span></div>`;
        })
        .join('');
    }
  }
}

function openConnDiagModal() {
  if (!els.connDiagOverlay) return;
  els.connDiagOverlay.classList.remove('hidden');
  syncConnTelemTicker();
  renderConnDiagModal();
}

function closeConnDiagModal() {
  if (!els.connDiagOverlay) return;
  els.connDiagOverlay.classList.add('hidden');
  syncConnTelemTicker();
}

async function runManualHealthProbe() {
  if (connTelem.manualProbeInFlight) return;
  connTelem.manualProbeInFlight = true;
  if (els.connDiagProbeBtn) {
    els.connDiagProbeBtn.disabled = true;
    els.connDiagProbeBtn.textContent = 'Testing…';
  }
  const startedAt = Date.now();
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, HEALTH_PROBE_TIMEOUT_MS);
  recordConnEvent('probe', `Manual /api/health (${HEALTH_PROBE_TIMEOUT_MS / 1000}s limit)`);
  try {
    const res = await fetch(`/api/health?_t=${Date.now()}`, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: ac.signal,
    });
    const rtt = Date.now() - startedAt;
    const data = await res.json().catch(() => ({}));
    const statusText = `HTTP ${res.status}${data.cmuxReachable === false ? ' (cmux offline)' : ''}`;
    connTelem.lastHealthStatus = statusText;
    connTelem.lastHealthMs = rtt;
    recordConnEvent(
      'probe',
      `${statusText} in ${rtt}ms${data.bridgeVersion ? ` (${data.bridgeVersion})` : ''}`,
      res.ok ? 'ok' : 'warn'
    );
    showToast(`Health ${res.status} in ${rtt}ms`);
  } catch (err) {
    const rtt = Date.now() - startedAt;
    const msg = timedOut
      ? `Timeout (${Math.round(HEALTH_PROBE_TIMEOUT_MS / 1000)}s)`
      : err?.message || 'Network error';
    connTelem.lastHealthStatus = msg;
    connTelem.lastHealthMs = rtt;
    recordConnEvent('probe', `Failed in ${rtt}ms: ${msg}`, 'err');
    showToast(`Health failed: ${msg}`, 'warn');
  } finally {
    clearTimeout(timer);
    connTelem.manualProbeInFlight = false;
    if (els.connDiagProbeBtn) {
      els.connDiagProbeBtn.disabled = false;
      els.connDiagProbeBtn.textContent = 'Test Health';
    }
    if (isConnDiagOpen()) renderConnDiagModal();
  }
}

async function copyConnDiagLog() {
  const lines = [
    `Relay Connection Diagnostics (${new Date().toISOString()})`,
    `Host: ${window.location.host} | UI: ${UI_VERSION} | Bridge: ${appState.bridgeVersion || '?'}`,
    `Phase: ${connTelem.phase} (${appState.connectionText}) | Attempt: ${connTelem.attempt} | Online: ${navigator.onLine}`,
    `Last issue: ${connTelem.lastReason || 'none'}`,
    `Last handshake: ${connTelem.lastReadyMs !== null ? `${connTelem.lastReadyMs}ms` : 'n/a'} | Last health: ${connTelem.lastHealthStatus || 'n/a'} (${connTelem.lastHealthMs ?? 'n/a'}ms)`,
    `Stream: id=${appState.sseClientId || 'none'} tab=${TAB_ID}`,
    '--- Events ---',
    ...connTelem.events.map((ev) => `${formatConnTs(ev.ts)} [${ev.tag}] ${ev.msg}`),
  ];
  const text = lines.join('\n');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast('Diagnostics copied');
  } catch {
    showToast('Could not copy log', 'warn');
  }
}

function setConnection(status, text) {
  if (
    appState.connectionRendered &&
    appState.connectionStatus === status &&
    appState.connectionText === text
  ) {
    return;
  }
  appState.connectionRendered = true;
  appState.connectionStatus = status;
  appState.connectionText = text;
  const breathing = isConnectionBreathing(status, text);
  const warnTone = status === 'warn';
  const dot = els.connPill.querySelector('.dot');
  if (dot) dot.className = `dot dot-${status}`;
  els.connText.textContent = text;
  els.connPill.classList.toggle('is-connecting', breathing);
  els.connPill.classList.toggle('is-connecting-warn', breathing && warnTone);
  if (els.brandConnDot) {
    els.brandConnDot.className = `brand-conn-dot dot dot-${status}`;
    els.brandConnDot.classList.toggle('is-connecting', breathing);
    els.brandConnDot.classList.toggle('is-connecting-warn', breathing && warnTone);
  }
  if (els.deckView) {
    els.deckView.classList.toggle('deck-offline', !isSessionLive());
    els.deckView.classList.toggle('deck-connecting', breathing);
    els.deckView.classList.toggle('deck-connecting-warn', breathing && warnTone);
  }
  if (!appState.snapshot && els.deckLoading && els.deckLoadingText) {
    const detailLine = getConnDetailLine();
    if (detailLine) {
      els.deckLoadingText.textContent = detailLine;
    } else if (status === 'error') {
      els.deckLoadingText.textContent =
        text === 'Forbidden'
          ? 'Access denied by Tailscale allowlist'
          : 'Mac offline — retrying connection…';
    } else if (text === 'Locked') {
      els.deckLoadingText.textContent = 'Sign in to connect to your Mac…';
    } else {
      els.deckLoadingText.textContent = 'Connecting to your Mac…';
    }
  }
  if (appState.selectedSurface) {
    syncControlLockState();
  }
  if (isConnDiagOpen()) {
    renderConnDiagModal();
  }
}

function formatClock(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatRelative(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function isDeckHidden() {
  return !els.surfaceView.classList.contains('hidden');
}

function handleBridgeEpoch(epoch) {
  if (!epoch) return;
  if (appState.bridgeEpoch && appState.bridgeEpoch !== epoch) {
    appState.lastScreenRev = 0;
    appState.lastRenderedRevision = null;
    appState.screenConfirmedFor = null;
    appState.terminalLines = [];
    appState.renderedTerminalLines = [];
    appState.terminalLineMeta = [];
    appState.pendingTerminalDirty = false;
    appState.pendingTerminalFullSync = false;
    syncControlLockState();
  }
  appState.bridgeEpoch = epoch;
}

function parseVersionNumber(v) {
  if (typeof v !== 'string') return null;
  const m = /^v(\d+)$/i.exec(v.trim());
  return m ? Number.parseInt(m[1], 10) : null;
}

function updateBridgeVersion(version) {
  appState.bridgeVersionObserved = true;
  appState.bridgeVersion = typeof version === 'string' && version.trim() ? version.trim() : null;
  renderVersionFooter();
  const uiNum = parseVersionNumber(UI_VERSION);
  const brNum = parseVersionNumber(appState.bridgeVersion);
  if (uiNum !== null && brNum !== null && brNum > uiNum) {
    checkForSwUpdate({ force: true });
  }
}

function renderVersionFooter() {
  const uiVer = UI_VERSION;
  const bridgeVer = appState.bridgeVersion;
  let label = `Relay ${uiVer}`;
  let mismatch = false;
  let updatable = false;

  if (appState.bridgeVersionObserved) {
    if (bridgeVer && bridgeVer === uiVer) {
      label = `Relay ${uiVer} · Bridge ${bridgeVer}`;
    } else if (!bridgeVer) {
      label = `UI ${uiVer} · Bridge <${uiVer} — restart bridge`;
      mismatch = true;
    } else {
      const uiNum = parseVersionNumber(uiVer);
      const brNum = parseVersionNumber(bridgeVer);
      mismatch = true;
      if (uiNum !== null && brNum !== null && brNum > uiNum) {
        label = `UI ${uiVer} · Bridge ${bridgeVer} — tap to update`;
        updatable = true;
      } else if (uiNum !== null && brNum !== null && brNum < uiNum) {
        label = `UI ${uiVer} · Bridge ${bridgeVer} — restart bridge`;
      } else {
        label = `UI ${uiVer} · Bridge ${bridgeVer} — tap to reload`;
        updatable = true;
      }
    }
  }

  if (els.prismOutput) {
  els.prismOutput.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    const sel = window.getSelection();
    if (sel && sel.toString().trim().length > 0) return;
    const row = e.target.closest('.tp-tool-row[data-tool-key]');
    if (!row) return;
    const key = row.getAttribute('data-tool-key');
    const expanded = row.classList.toggle('is-expanded');
    if (key) {
      if (expanded) prismToolExpandState.add(key);
      else prismToolExpandState.delete(key);
    }
  });
}

if (els.deckVersion) {
    els.deckVersion.textContent = label;
    els.deckVersion.classList.toggle('is-mismatch', mismatch);
    els.deckVersion.classList.toggle('is-updatable', updatable);
    els.deckVersion.title = updatable
      ? 'Tap to clear cached UI and reload'
      : mismatch
        ? 'Restart Relay bridge on your Mac to match UI version'
        : `UI ${uiVer}${bridgeVer ? ` · Bridge ${bridgeVer}` : ''}`;
  }
  if (els.authVersion) {
    els.authVersion.textContent = label;
  }
}

async function reloadFreshApp() {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('cmux-remote-')).map((k) => caches.delete(k))
      );
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.race([
        Promise.all(
          regs.map(async (r) => {
            await r.update().catch(() => {});
            if (r.waiting) {
              try {
                r.waiting.postMessage({ type: 'relay_skip_waiting' });
              } catch {
                // ignore
              }
            }
          })
        ),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  } catch {
    // best-effort cache clear
  }
  const cacheBust = encodeURIComponent(appState.bridgeVersion || String(Date.now()));
  window.location.replace(`/?_v=${cacheBust}`);
}

function showForbidden(reason) {
  stopTerminalLoading();
  surfaceScreenCache.clear();
  clearCachedSnapshot();
  disconnectStream({ disarm: true });
  els.authOverlay.classList.add('hidden');
  els.forbiddenBanner.innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = 'Access denied';
  const msg = document.createElement('div');
  msg.textContent = reason || 'Your Tailscale account is not in ALLOWED_TAILSCALE_USERS.';
  els.forbiddenBanner.append(strong, msg);
  els.forbiddenBanner.classList.remove('hidden');
  if (els.deckLoading) els.deckLoading.classList.add('hidden');
  setConnection('error', 'Forbidden');
}

function showAuthPrompt(message) {
  stopTerminalLoading();
  surfaceScreenCache.clear();
  clearCachedSnapshot();
  disconnectStream({ disarm: true });
  els.forbiddenBanner.classList.add('hidden');
  if (message) {
    els.authError.textContent = message;
    els.authError.classList.remove('hidden');
  } else {
    els.authError.classList.add('hidden');
  }
  els.authOverlay.classList.remove('hidden');
  setConnection('idle', 'Locked');
  els.authTokenInput.focus();
}

async function apiFetch(url, options = {}) {
  const hasBody = options.body !== undefined;
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });

  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showAuthPrompt(data.code === 'session_expired' ? 'Session expired. Sign in again.' : '');
    throw new Error(data.error || 'Authentication required');
  }
  if (res.status === 403) {
    if (data.code === 'forbidden_user') {
      showForbidden(data.error);
    }
    throw new Error(data.error || 'Forbidden');
  }
  if (res.status === 504 && data.outcomeUnknown) {
    throw new Error('Timed out — outcome unknown. Check Raw terminal before retrying.');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function getSelectedWorkspaceObj() {
  return appState.snapshot?.workspaces.find((w) => w.ref === appState.selectedWorkspace) || null;
}

function getSelectedSurfaceObj() {
  const ws = getSelectedWorkspaceObj();
  if (!ws || !appState.selectedSurface) return null;
  return ws.surfaces.find((s) => s.ref === appState.selectedSurface) || null;
}

function getCanonicalSurfaceKey(surfaceRef, workspaceRef = appState.selectedWorkspace) {
  if (!surfaceRef) return null;
  const workspaces = appState.snapshot?.workspaces || [];
  if (workspaceRef) {
    const ws = workspaces.find((w) => w.ref === workspaceRef || w.uuid === workspaceRef);
    const surf = ws?.surfaces?.find((s) => s.ref === surfaceRef || s.uuid === surfaceRef);
    if (surf) return surf.uuid || surf.ref;
  }
  for (const ws of workspaces) {
    const surf = ws.surfaces?.find((s) => s.ref === surfaceRef || s.uuid === surfaceRef);
    if (surf) return surf.uuid || surf.ref;
  }
  return surfaceRef;
}

function saveCurrentDraft() {
  if (!appState.selectedSurface) return;
  const key = getCanonicalSurfaceKey(appState.selectedSurface, appState.selectedWorkspace);
  if (!key) return;
  const val = els.promptInput.value;
  if (val) {
    appState.draftsBySurface.set(key, val);
  } else {
    appState.draftsBySurface.delete(key);
  }
}

function restoreDraftForSelectedSurface() {
  const key = getCanonicalSurfaceKey(appState.selectedSurface, appState.selectedWorkspace);
  els.promptInput.value = (key && appState.draftsBySurface.get(key)) || '';
  autoResizeTextarea();
}

function surfaceRole(surf) {
  if (surf?.role) return surf.role;
  const title = (surf?.title || '').toLowerCase();
  if (
    /(?:^|[\s/:_-])(agy|antigravity|claude|codex|gemini|aider|opencode|goose|amp|cline|copilot|kiro|droid|qwen|windsurf|pi)(?:\b|$)/i.test(
      title
    )
  ) {
    return 'agent';
  }
  if (
    /\b(npm|pnpm|yarn|bun|vite|next|nuxt|uvicorn|gunicorn|fastapi|rails|django|flask|docker|postgres|redis|supabase|dev|serve|watch|server)\b/i.test(
      title
    )
  ) {
    return 'server';
  }
  return 'shell';
}

function surfaceRoleOrder(surf) {
  const role = surfaceRole(surf);
  if (role === 'agent') return 0;
  if (role === 'server') return 1;
  return 2;
}

function pickPrimarySurface(ws) {
  const agents = ws.surfaces.filter((s) => surfaceRole(s) === 'agent');
  if (agents.length > 0) {
    return (
      agents.find((s) => s.activity === 'needs_input') ||
      agents.find((s) => s.activity === 'working') ||
      agents.find((s) => s.focused) ||
      agents.find((s) => s.selected) ||
      agents[0]
    );
  }
  const agentSurfRef = ws.sidebar?.agents?.[0]?.surfaceRef;
  if (agentSurfRef) {
    const match = ws.surfaces.find((s) => s.ref === agentSurfRef);
    if (match) return match;
  }
  return (
    ws.surfaces.find((s) => s.focused && s.type === 'terminal') ||
    ws.surfaces.find((s) => s.selected && s.type === 'terminal') ||
    ws.surfaces.find((s) => s.type === 'terminal') ||
    ws.surfaces[0] ||
    null
  );
}

function getAgentKind(ws) {
  const kind = ws.sidebar?.agents?.[0]?.kind;
  if (kind) return kind;
  const surf = pickPrimarySurface(ws);
  if (surf?.title) {
    const lower = surf.title.toLowerCase();
    if (/(?:^|[\s/:_-])agy(?:\b|$)/.test(lower)) return 'agy';
    if (lower.includes('claude')) return 'claude';
    if (lower.includes('codex')) return 'codex';
    if (lower.includes('gemini')) return 'gemini';
  }
  return '';
}

function rebuildNotificationIndex(snapshot) {
  const byWs = new Map();
  const wsRefByUuid = new Map();
  for (const w of snapshot?.workspaces || []) {
    if (w.uuid) wsRefByUuid.set(w.uuid, w.ref);
  }
  const all = snapshot?.notifications || [];
  for (const n of all) {
    if (!n.workspaceRef) continue;
    const canonicalWsRef = wsRefByUuid.get(n.workspaceRef) || n.workspaceRef;
    let list = byWs.get(canonicalWsRef);
    if (!list) {
      list = [];
      byWs.set(canonicalWsRef, list);
    }
    list.push(n);
  }
  appState.notificationsByWorkspace = byWs;
}

function getWorkspaceNotifications(ws) {
  return appState.notificationsByWorkspace.get(ws.ref) || [];
}

function getWorkspaceSurfaceStats(ws) {
  const surfaces = ws.surfaces || [];
  const total = surfaces.length;
  let agents = 0;
  let workingAgents = 0;
  let needsInputAgents = 0;
  let servers = 0;

  for (const s of surfaces) {
    const role = surfaceRole(s);
    if (role === 'agent') {
      agents++;
      if (s.activity === 'working') workingAgents++;
      else if (s.activity === 'needs_input') needsInputAgents++;
    } else if (role === 'server') {
      servers++;
    }
  }

  return {
    total,
    agents,
    workingAgents,
    needsInputAgents,
    activeAgents: workingAgents + needsInputAgents,
    servers,
  };
}

function appendSurfaceMetaParts(container, stats) {
  if (!stats || stats.total === 0) return;

  const parts = [];
  if (stats.needsInputAgents > 0) {
    parts.push({ text: `${stats.needsInputAgents} waiting`, cls: 'row-stat-warn' });
  } else if (stats.workingAgents > 0) {
    parts.push({ text: `${stats.workingAgents} active`, cls: 'row-stat-active' });
  } else if (stats.agents > 0) {
    parts.push({ text: `${stats.agents} ${stats.agents === 1 ? 'agent' : 'agents'}`, cls: 'row-stat-agent' });
  }

  if (stats.total > 0 && (parts.length === 0 || stats.total > stats.agents || stats.activeAgents > 0)) {
    const showTotal =
      parts.length === 0 ||
      stats.total > stats.agents ||
      (stats.activeAgents > 0 && stats.total > stats.activeAgents);
    if (showTotal) {
      parts.push({ text: `${stats.total} ${stats.total === 1 ? 'surface' : 'surfaces'}`, cls: '' });
    }
  }

  parts.forEach((p, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'row-stat-sep';
      sep.textContent = '·';
      container.append(sep);
    }
    const span = document.createElement('span');
    if (p.cls) span.className = p.cls;
    span.textContent = p.text;
    container.append(span);
  });
}

function getWorkspaceSummaryText(ws) {
  const notifs = getWorkspaceNotifications(ws);
  const unread = notifs.find((n) => !n.isRead);

  if (unread) {
    return unread.body || unread.title;
  }
  if (ws.sidebar?.progressLabel) {
    return ws.sidebar.progressLabel;
  }
  const latestLog = ws.sidebar?.logs?.[ws.sidebar.logs.length - 1];
  if (latestLog?.message) {
    return latestLog.message;
  }
  const workingAgents = (ws.surfaces || []).filter(
    (s) => surfaceRole(s) === 'agent' && s.activity === 'working'
  );
  if (workingAgents.length > 0) {
    const names = workingAgents.map((s) => s.title).slice(0, 2).join(', ');
    return `${names} · working…`;
  }
  if (ws.sidebar?.statuses?.length) {
    const first = ws.sidebar.statuses[0];
    const val = (first.value || first.key || '').trim();
    const isStaleRunning = ws.status === 'idle' && /^(running|working|busy|thinking)$/i.test(val);
    if (val && !isStaleRunning) {
      return val;
    }
  }
  if (ws.status === 'working') return 'Working on current task…';
  if (ws.status === 'needs_input') return 'Waiting for input';
  if (ws.status === 'ended') return 'Session ended';

  const surfaces = ws.surfaces || [];
  const prioritized = [
    ...surfaces.filter((s) => surfaceRole(s) === 'agent'),
    ...surfaces.filter((s) => surfaceRole(s) === 'server'),
  ];
  const labels = [];
  for (const s of prioritized) {
    const t = (s.title || '').trim();
    if (!t || t === ws.title || labels.includes(t)) continue;
    labels.push(t);
    if (labels.length >= 3) break;
  }
  if (labels.length > 0) {
    return labels.join(' · ');
  }
  if (ws.justFinished) return 'Finished · ready for review';
  return 'Standby';
}

function getWorkspaceTimestamp(ws) {
  const notifs = getWorkspaceNotifications(ws);
  if (notifs[0]?.timestamp) return formatRelative(notifs[0].timestamp);
  const agentTs = ws.sidebar?.agents?.[0]?.lastActivityAt;
  if (agentTs) return formatRelative(agentTs);
  const logTs = ws.sidebar?.logs?.[ws.sidebar.logs.length - 1]?.timestamp;
  if (logTs) return formatRelative(logTs);
  return '';
}

function clearConfirmedScreen() {
  appState.screenConfirmedFor = null;
  syncControlLockState();
}

function isControlReady() {
  if (!appState.selectedSurface) return false;
  const surf = getSelectedSurfaceObj();
  if (!surf) return false;
  const key = surf.uuid || surf.ref;
  return Boolean(key) && appState.screenConfirmedFor === key;
}

function getControlLockInfo() {
  const surf = getSelectedSurfaceObj();
  const key = surf ? surf.uuid || surf.ref : null;
  const confirmed = Boolean(key) && appState.screenConfirmedFor === key;

  if (appState.sendingPrompt) {
    const isKey = typeof appState.sendingAction === 'string' && appState.sendingAction.startsWith('key:');
    return {
      locked: true,
      sending: true,
      tone: 'info',
      spinner: true,
      dotClass: 'dot-working',
      shortLabel: 'Sending',
      detailText: isKey ? 'Sending key to terminal…' : 'Sending message…',
      toastText: 'Sending in progress…',
    };
  }

  if (appState.snapshot && appState.selectedSurface && !surf) {
    return {
      locked: true,
      sending: false,
      tone: 'error',
      spinner: false,
      dotClass: 'dot-error',
      shortLabel: 'Ended',
      detailText: 'Surface is no longer active',
      toastText: 'This surface is no longer active in cmux',
    };
  }

  if (!isSessionLive()) {
    const label = appState.connectionText || 'Offline';
    const telemDetail = getConnDetailLine();
    if (appState.connectionStatus === 'error') {
      return {
        locked: true,
        sending: false,
        tone: 'error',
        spinner: false,
        dotClass: 'dot-error',
        shortLabel: label,
        detailText: telemDetail || 'Mac offline — controls paused',
        toastText: 'Mac is offline — reconnect cmux to send input',
      };
    }
    if (appState.connectionStatus === 'warn') {
      return {
        locked: true,
        sending: false,
        tone: 'warn',
        spinner: true,
        dotClass: 'dot-warn',
        shortLabel: label,
        detailText: telemDetail || 'Connection stale — waiting for Live sync…',
        toastText: 'Connection is stale — waiting for Live sync',
      };
    }
    return {
      locked: true,
      sending: false,
      tone: 'info',
      spinner: label !== 'Locked' && label !== 'Paused',
      dotClass: 'dot-idle',
      shortLabel: label,
      detailText: telemDetail || (label === 'Locked' ? 'Session locked — sign in to continue' : 'Reconnecting to Mac…'),
      toastText: label === 'Locked' ? 'Sign in to continue' : 'Reconnecting to Mac — wait for Live sync',
    };
  }

  if (!surf || !confirmed) {
    return {
      locked: true,
      sending: false,
      tone: 'info',
      spinner: true,
      dotClass: 'dot-idle',
      shortLabel: 'Syncing',
      detailText: 'Syncing live terminal…',
      toastText: 'Syncing live terminal — ready in a moment',
    };
  }

  return {
    locked: false,
    sending: false,
    tone: 'info',
    spinner: false,
    dotClass: 'dot-ok',
    shortLabel: 'Live',
    detailText: '',
    toastText: '',
  };
}

function syncControlLockState() {
  const surf = getSelectedSurfaceObj();
  const lock = getControlLockInfo();
  const ready = !lock.locked;

  for (let i = 0; i < keyButtons.length; i++) {
    const btn = keyButtons[i];
    btn.disabled = !ready;
    const keyName = btn.dataset.key || '';
    btn.classList.toggle('is-loading', appState.sendingPrompt && appState.sendingAction === `key:${keyName}`);
  }
  if (els.rawKeysStrip) {
    els.rawKeysStrip.classList.toggle('is-locked', lock.locked);
  }

  const sendingText = appState.sendingPrompt && appState.sendingAction === 'text';
  els.promptInput.disabled = !ready;
  els.sendBtn.disabled = !ready || els.promptInput.value.trim().length === 0;
  els.sendBtn.classList.toggle('is-loading', sendingText);
  els.sendBtn.setAttribute('aria-busy', sendingText ? 'true' : 'false');
  els.composerForm.classList.toggle('is-locked', lock.locked && !lock.sending);
  els.composerForm.classList.toggle('is-sending', lock.sending);

  if (els.detailConnPill && els.detailConnText) {
    const showDetailPill = Boolean(appState.selectedSurface) && lock.locked;
    const detailBreathing = showDetailPill && lock.spinner;
    const detailWarn = detailBreathing && lock.tone === 'warn';
    els.detailConnPill.classList.toggle('hidden', !showDetailPill);
    els.detailConnPill.classList.toggle('is-connecting', detailBreathing);
    els.detailConnPill.classList.toggle('is-connecting-warn', detailWarn);
    if (els.surfaceView) {
      els.surfaceView.classList.toggle('surface-connecting', detailBreathing);
      els.surfaceView.classList.toggle('surface-connecting-warn', detailWarn);
    }
    if (showDetailPill) {
      const dot = els.detailConnPill.querySelector('.dot');
      if (dot) dot.className = `dot ${lock.dotClass}`;
      els.detailConnText.textContent = lock.shortLabel;
    }
  }

  if (els.composerStatus && els.composerStatusText) {
    const showStatus = Boolean(appState.selectedSurface) && lock.locked && Boolean(lock.detailText);
    els.composerStatus.classList.toggle('hidden', !showStatus);
    if (showStatus) {
      els.composerStatus.classList.toggle('has-spinner', lock.spinner);
      els.composerStatus.classList.toggle('is-warn', lock.tone === 'warn');
      els.composerStatus.classList.toggle('is-error', lock.tone === 'error');
      els.composerStatusText.textContent = lock.detailText;
    }
  }

  if (!appState.selectedSurface) {
    els.surfaceWarningBanner.classList.add('hidden');
    return;
  }

  if (appState.snapshot && !surf) {
    els.surfaceWarningBanner.textContent = `Session surface (${appState.selectedSurface}) is no longer active in cmux. Controls locked.`;
    els.surfaceWarningBanner.classList.remove('hidden');
  } else {
    els.surfaceWarningBanner.classList.add('hidden');
  }
}

function renderHealthBanner(snapshot) {
  const health = snapshot.health;
  if (!health) return;

  if (snapshot.staleSince) {
    els.healthBanner.className = 'banner banner-warn';
    els.healthBanner.innerHTML = '';
    const strong = document.createElement('strong');
    strong.textContent = 'Connection paused — showing last snapshot';
    const msg = document.createElement('div');
    msg.textContent = health.error || 'Trying to reconnect to local cmux…';
    els.healthBanner.append(strong, msg);
    els.healthBanner.classList.remove('hidden');
    setConnection('warn', 'Stale');
    return;
  }

  if (!health.cmuxReachable) {
    els.healthBanner.className = 'banner banner-danger';
    els.healthBanner.innerHTML = '';
    const strong = document.createElement('strong');
    strong.textContent = 'cmux not reachable on Mac';
    const msg = document.createElement('div');
    msg.textContent = health.hint || health.error || 'Open cmux and enable socket access in Settings.';
    els.healthBanner.append(strong, msg);
    els.healthBanner.classList.remove('hidden');
    setConnection('error', 'Offline');
    return;
  }

  if (health.mockMode) {
    els.healthBanner.className = 'banner';
    els.healthBanner.innerHTML = '';
    const strong = document.createElement('strong');
    strong.textContent = 'Mock mode';
    const msg = document.createElement('div');
    msg.textContent = 'Running with simulated sessions. Start without MOCK_MODE=1 to control live cmux.';
    els.healthBanner.append(strong, msg);
    els.healthBanner.classList.remove('hidden');
  } else {
    els.healthBanner.classList.add('hidden');
  }
}

function isWorkspaceExplicitNeedsInput(ws) {
  if (!ws) return false;
  if ((ws.surfaces || []).some((s) => s.activity === 'needs_input')) return true;
  return ws.status === 'needs_input' && (ws.unreadCount || 0) === 0;
}

function isWorkspaceAttention(ws) {
  if (!ws) return false;
  return ws.status === 'needs_input' || (ws.unreadCount || 0) > 0 || Boolean(ws.justFinished);
}

function renderTeamPulse(workspaces) {
  let needsInput = 0;
  let doneUnseen = 0;
  let working = 0;
  let standby = 0;
  for (const ws of workspaces) {
    if (isWorkspaceExplicitNeedsInput(ws)) needsInput++;
    else if (isWorkspaceAttention(ws)) doneUnseen++;
    else if (ws.status === 'working') working++;
    else standby++;
  }

  const parts = [];
  if (needsInput > 0) parts.push(`${needsInput} needs input`);
  if (doneUnseen > 0) parts.push(`${doneUnseen} done`);
  if (working > 0) parts.push(`${working} working`);
  if (standby > 0 || parts.length === 0) parts.push(`${standby} standby`);
  els.teamSummary.textContent = parts.join(' · ');

  if (appState.lastSyncAt) {
    els.telemSync.textContent = formatClock(appState.lastSyncAt);
  }
}

function matchesFilter(ws, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  const hay = [
    ws.title,
    ws.ref,
    ws.sidebar?.gitBranch,
    getAgentKind(ws),
    getWorkspaceSummaryText(ws),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function buildAttentionCard(ws) {
  const agentKind = getAgentKind(ws);
  const summary = getWorkspaceSummaryText(ws);
  const rel = getWorkspaceTimestamp(ws);
  const isApproval = isWorkspaceExplicitNeedsInput(ws);

  const card = document.createElement('div');
  card.className = 'attention-card attention-card-pulse';

  const top = document.createElement('div');
  top.className = 'card-top';

  const idWrap = document.createElement('div');
  idWrap.className = 'card-identity';

  const dot = document.createElement('span');
  dot.className = `dot ${isApproval ? 'dot-needs_input' : 'dot-done'}`;

  const title = document.createElement('span');
  title.className = 'card-title';
  title.textContent = ws.title || ws.ref;

  idWrap.append(dot, title);
  if (agentKind) {
    const badge = document.createElement('span');
    badge.className = 'agent-badge';
    badge.textContent = agentKind;
    idWrap.append(badge);
  }

  top.append(idWrap);
  if (rel) {
    const right = document.createElement('div');
    right.className = 'card-meta-right mono';
    right.textContent = rel;
    top.append(right);
  }

  const summaryEl = document.createElement('p');
  summaryEl.className = 'card-summary';
  summaryEl.textContent = summary;

  card.append(top, summaryEl);

  const stats = getWorkspaceSurfaceStats(ws);
  const pills = [];
  pills.push(
    isApproval
      ? { label: 'Needs input', tone: 'warn' }
      : { label: 'Done', tone: 'accent' }
  );
  if (stats.activeAgents > 0) {
    pills.push({
      label: `${stats.activeAgents} active ${stats.activeAgents === 1 ? 'agent' : 'agents'}`,
      tone: isApproval ? 'warn' : 'accent',
    });
  } else if (stats.agents > 0) {
    pills.push({
      label: `${stats.agents} ${stats.agents === 1 ? 'agent' : 'agents'}`,
      tone: 'neutral',
    });
  }
  if (stats.total > 0) {
    pills.push({
      label: `${stats.total} ${stats.total === 1 ? 'surface' : 'surfaces'}`,
      tone: 'neutral',
    });
  }
  if (ws.sidebar?.prLabel || ws.sidebar?.pr) {
    pills.push({ label: ws.sidebar.prLabel || ws.sidebar.pr, tone: 'accent' });
  }
  if (ws.unreadCount > 0) {
    pills.push({
      label: `${ws.unreadCount} new update${ws.unreadCount > 1 ? 's' : ''}`,
      tone: isApproval ? 'warn' : 'accent',
    });
  }

  if (pills.length > 0) {
    const pillRow = document.createElement('div');
    pillRow.className = 'pill-row';
    for (const p of pills) {
      const span = document.createElement('span');
      span.className = `mini-pill${p.tone !== 'neutral' ? ` mini-pill-${p.tone}` : ''}`;
      span.textContent = p.label;
      pillRow.append(span);
    }
    card.append(pillRow);
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'btn btn-primary';
  openBtn.textContent = 'Open';
  openBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const latest = appState.snapshot?.workspaces.find((w) => w.ref === ws.ref) || ws;
    openWorkspace(latest);
  });
  actions.append(openBtn);

  if (ws.unreadCount > 0 || ws.justFinished) {
    const readBtn = document.createElement('button');
    readBtn.type = 'button';
    readBtn.className = 'btn btn-secondary';
    readBtn.textContent = ws.unreadCount > 0 ? 'Mark read' : 'Standby';
    readBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (readBtn.disabled) return;
      const wasUnread = ws.unreadCount > 0;
      const prevLabel = readBtn.textContent;
      readBtn.disabled = true;
      readBtn.textContent = wasUnread ? 'Clearing…' : 'Updating…';
      try {
        await apiFetch('/api/notifications/read', {
          method: 'POST',
          body: JSON.stringify({ workspace: ws.ref }),
        });
        const liveWs = appState.snapshot?.workspaces.find((w) => w.ref === ws.ref);
        if (liveWs) {
          liveWs.justFinished = false;
          renderTeamRoster(appState.snapshot);
        }
        showToast(wasUnread ? 'Marked read' : 'Moved to standby');
      } catch (err) {
        readBtn.disabled = false;
        readBtn.textContent = prevLabel;
        showToast(err.message);
      }
    });
    actions.append(readBtn);
  }

  card.addEventListener('click', () => {
    const latest = appState.snapshot?.workspaces.find((w) => w.ref === ws.ref) || ws;
    openWorkspace(latest);
  });
  card.append(actions);
  return card;
}

function buildCompactRow(ws, isWorking) {
  const agentKind = getAgentKind(ws);
  const summary = getWorkspaceSummaryText(ws);
  const stats = getWorkspaceSurfaceStats(ws);

  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'team-row';
  row.addEventListener('click', () => {
    const latest = appState.snapshot?.workspaces.find((w) => w.ref === ws.ref) || ws;
    openWorkspace(latest);
  });

  const left = document.createElement('div');
  left.className = 'row-left';

  const dot = document.createElement('span');
  dot.className = `dot ${isWorking ? 'dot-working' : ws.status === 'ended' ? 'dot-ended' : 'dot-standby'}`;

  const textWrap = document.createElement('div');
  textWrap.className = 'row-text';

  const titleLine = document.createElement('div');
  titleLine.className = 'row-title-line';

  const title = document.createElement('span');
  title.className = 'row-title';
  title.textContent = ws.title || ws.ref;
  titleLine.append(title);

  if (agentKind) {
    const badge = document.createElement('span');
    badge.className = 'agent-badge';
    badge.textContent = agentKind;
    titleLine.append(badge);
  }

  const sub = document.createElement('div');
  sub.className = 'row-sub';
  sub.textContent = summary;

  textWrap.append(titleLine, sub);
  left.append(dot, textWrap);

  const right = document.createElement('div');
  right.className = 'row-right';

  const meta = document.createElement('div');
  meta.className = 'row-right-inline';
  appendSurfaceMetaParts(meta, stats);
  const chev = document.createElement('span');
  chev.className = 'chevron';
  chev.setAttribute('aria-hidden', 'true');
  const chevSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevSvg.setAttribute('viewBox', '0 0 10 16');
  chevSvg.setAttribute('width', '7');
  chevSvg.setAttribute('height', '11');
  chevSvg.setAttribute('fill', 'none');
  chevSvg.setAttribute('stroke', 'currentColor');
  chevSvg.setAttribute('stroke-width', '2');
  chevSvg.setAttribute('stroke-linecap', 'round');
  chevSvg.setAttribute('stroke-linejoin', 'round');
  const chevPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  chevPath.setAttribute('d', 'M2 2l6 6-6 6');
  chevSvg.append(chevPath);
  chev.append(chevSvg);
  meta.append(chev);
  right.append(meta);

  if (isWorking && typeof ws.sidebar?.progress === 'number') {
    const bar = document.createElement('div');
    bar.className = 'mini-progress';
    const fill = document.createElement('div');
    fill.className = 'mini-progress-fill';
    fill.style.width = `${Math.max(8, Math.min(100, Math.round(ws.sidebar.progress * 100)))}%`;
    bar.append(fill);
    right.append(bar);
  }

  row.append(left, right);
  return row;
}

function getWorkspaceRenderSignature(ws, kind) {
  const stats = getWorkspaceSurfaceStats(ws);
  return [
    kind,
    ws.ref,
    ws.title,
    ws.status,
    ws.unreadCount,
    ws.justFinished ? '1' : '0',
    getAgentKind(ws),
    getWorkspaceSummaryText(ws),
    getWorkspaceTimestamp(ws),
    stats.total,
    stats.agents,
    stats.workingAgents,
    stats.needsInputAgents,
    ws.sidebar?.prLabel || ws.sidebar?.pr || '',
    typeof ws.sidebar?.progress === 'number' ? Math.round(ws.sidebar.progress * 100) : '',
  ].join('\0');
}

function reconcileList(container, items, cache, kind, builder) {
  const desiredNodes = [];
  for (const ws of items) {
    const sig = getWorkspaceRenderSignature(ws, kind);
    let entry = cache.get(ws.ref);
    if (!entry || entry.sig !== sig) {
      entry = { sig, el: builder(ws) };
      cache.set(ws.ref, entry);
    }
    desiredNodes.push(entry.el);
  }

  // Reconcile DOM children in place without destroying unchanged nodes
  for (let i = 0; i < desiredNodes.length; i++) {
    const target = desiredNodes[i];
    const current = container.children[i];
    if (current !== target) {
      container.insertBefore(target, current || null);
    }
  }
  while (container.children.length > desiredNodes.length) {
    container.lastElementChild?.remove();
  }
}

function renderTeamRoster(snapshot) {
  appState.rosterDirty = false;
  if (els.deckLoading) {
    els.deckLoading.classList.add('hidden');
  }
  const allWorkspaces = snapshot.workspaces || [];
  renderTeamPulse(allWorkspaces);

  const query = appState.searchQuery.trim();
  const filtered = allWorkspaces.filter((ws) => matchesFilter(ws, query));

  const attention = [];
  const working = [];
  const ready = [];

  for (const ws of filtered) {
    if (isWorkspaceAttention(ws)) {
      attention.push(ws);
    } else if (ws.status === 'working') {
      working.push(ws);
    } else {
      ready.push(ws);
    }
  }

  // Sort Done · Needs Input so explicit needs_input comes first, then unread, then justFinished
  attention.sort((a, b) => {
    const rank = (w) =>
      isWorkspaceExplicitNeedsInput(w) ? 3 : (w.unreadCount || 0) > 0 ? 2 : w.justFinished ? 1 : 0;
    return rank(b) - rank(a);
  });

  const hasUnread =
    (snapshot.notifications || []).some((n) => !n.isRead) ||
    allWorkspaces.some((w) => Boolean(w.justFinished));
  els.markAllReadBtn.classList.toggle('hidden', !hasUnread);

  // Prune stale cache entries for closed workspaces
  const liveRefs = new Set(allWorkspaces.map((w) => w.ref));
  for (const ref of rosterCardCache.keys()) {
    if (!liveRefs.has(ref)) rosterCardCache.delete(ref);
  }
  for (const ref of rosterRowCache.keys()) {
    if (!liveRefs.has(ref)) rosterRowCache.delete(ref);
  }

  // Attention section
  els.attentionCount.textContent = String(attention.length);
  reconcileList(els.attentionList, attention, rosterCardCache, 'attention', (ws) => buildAttentionCard(ws));
  els.attentionSection.classList.toggle('hidden', attention.length === 0);

  // Working section
  els.workingCount.textContent = String(working.length);
  reconcileList(els.workingList, working, rosterRowCache, 'working', (ws) => buildCompactRow(ws, true));
  els.workingSection.classList.toggle('hidden', working.length === 0);

  // Ready / Standby section
  els.readyCount.textContent = String(ready.length);
  reconcileList(els.readyList, ready, rosterRowCache, 'ready', (ws) => buildCompactRow(ws, false));
  els.readySection.classList.toggle('hidden', ready.length === 0);

  els.emptyTeam.classList.toggle('hidden', filtered.length > 0);
}

function flushRosterIfDirty() {
  if (appState.rosterDirty && appState.snapshot) {
    renderTeamRoster(appState.snapshot);
  }
}

function openWorkspace(ws, preferredSurfaceRef) {
  if (!isSessionLive()) {
    const label = appState.connectionText || 'Offline';
    const message =
      label === 'Offline'
        ? 'Mac is offline — reconnect cmux to open workspaces'
        : label === 'Stale'
          ? 'Connection is stale — waiting for Live sync'
          : `Not connected (${label}) — wait for Live before opening`;
    showToast(message, 'warn');
    if (
      !document.hidden &&
      !appState.eventSource &&
      els.authOverlay.classList.contains('hidden') &&
      els.forbiddenBanner.classList.contains('hidden')
    ) {
      connectStream();
    }
    return;
  }
  const surf =
    (preferredSurfaceRef && ws.surfaces.find((s) => s.ref === preferredSurfaceRef)) ||
    pickPrimarySurface(ws);
  if (!surf) {
    showToast('No active surface in this session');
    return;
  }
  openSurface(ws.ref, surf.ref);
}

function renderSurfaceHeader() {
  const ws = getSelectedWorkspaceObj();
  const surf = getSelectedSurfaceObj();

  els.detailTitle.textContent = ws?.title || appState.selectedWorkspace || 'Workspace';
  const subParts = [];
  if (surf?.title) subParts.push(surf.title);
  if (ws?.sidebar?.gitBranch) subParts.push(ws.sidebar.gitBranch);
  els.detailSubtitle.textContent = subParts.join(' · ');

  const status = surf?.activity && surf.activity !== 'idle' ? surf.activity : surf ? 'ok' : ws?.status || 'idle';
  els.detailStatusDot.className = `dot dot-${status}`;

  els.promptInput.placeholder = `Message ${surf?.title || ws?.title || 'agent'}…`;

  // Multi-surface pill bar (skip rebuild when surface strip signature is unchanged)
  if (ws && ws.surfaces.length > 1) {
    const ordered = [...ws.surfaces].sort((a, b) => surfaceRoleOrder(a) - surfaceRoleOrder(b));
    const stripSig =
      `${ws.ref}|${appState.selectedSurface}|` +
      ordered.map((s) => `${s.ref}:${s.title}:${surfaceRole(s)}:${s.activity || ''}`).join(',');

    if (stripSig !== appState.lastSurfaceStripSig) {
      appState.lastSurfaceStripSig = stripSig;
      const frag = document.createDocumentFragment();
      for (const s of ordered) {
        const role = surfaceRole(s);
        const isAgent = role === 'agent';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `surface-pill ${isAgent ? 'surface-pill-agent' : 'surface-pill-utility'}${
          s.ref === appState.selectedSurface ? ' active' : ''
        }`;

        if (isAgent) {
          const dot = document.createElement('span');
          const dotState =
            s.activity === 'working'
              ? 'working'
              : s.activity === 'needs_input'
                ? 'needs_input'
                : 'ok';
          dot.className = `dot dot-${dotState}`;
          btn.append(dot);
        } else {
          const tag = document.createElement('span');
          tag.className = 'surface-pill-tag';
          const isPathTitle = /^(?:~|\.{1,3})?\/[^\s]*$/.test((s.title || '').trim());
          tag.textContent = role === 'server' ? 'srv' : isPathTitle ? 'dir' : 'sh';
          btn.append(tag);
        }

        const label = document.createElement('span');
        label.className = 'surface-pill-label';
        label.textContent = s.title || s.ref;
        btn.title = s.title || s.ref;
        btn.append(label);

        btn.addEventListener('click', () => {
          if (s.ref !== appState.selectedSurface) {
            openSurface(ws.ref, s.ref);
          }
        });
        frag.append(btn);
      }
      els.surfaceStrip.replaceChildren(frag);
    }
    els.surfaceStrip.classList.remove('hidden');
  } else {
    appState.lastSurfaceStripSig = '';
    els.surfaceStrip.classList.add('hidden');
  }
}

function renderCaffeinateButton(caff) {
  if (!caff) return;
  appState.caffeinateSupported = Boolean(caff.supported);
  appState.caffeinateActive = Boolean(caff.active);
  els.awakeToggleBtn.classList.toggle('hidden', !appState.caffeinateSupported);
  els.awakeToggleBtn.classList.toggle('active', appState.caffeinateActive);
  els.awakeToggleBtn.setAttribute('aria-pressed', String(appState.caffeinateActive));
  els.awakeToggleBtn.title = appState.caffeinateActive
    ? 'Mac awake (caffeinate on) — tap to allow sleep'
    : 'Keep Mac awake (caffeinate)';
}

function isIosBrowser() {
  const ua = navigator.userAgent || '';
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function isStandalonePwa() {
  return (
    window.matchMedia?.('(display-mode: standalone)')?.matches === true ||
    navigator.standalone === true
  );
}

function isWebPushAvailable() {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const output = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

function uint8ArrayToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function syncAppBadge(count) {
  if (typeof navigator.setAppBadge !== 'function') return;
  if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return;
  const next = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (appState.lastSyncedBadge === next) return;
  appState.lastSyncedBadge = next;
  if (next > 0) {
    navigator.setAppBadge(next).catch(() => {});
  } else if (typeof navigator.clearAppBadge === 'function') {
    navigator.clearAppBadge().catch(() => {});
  } else {
    navigator.setAppBadge(0).catch(() => {});
  }
}

function renderPushButton() {
  if (!els.pushToggleBtn) return;
  const showBtn = isWebPushAvailable() || (isIosBrowser() && !isStandalonePwa());
  appState.pushSupported = isWebPushAvailable();
  els.pushToggleBtn.classList.toggle('hidden', !showBtn);
  els.pushToggleBtn.classList.toggle('active', appState.pushActive);
  els.pushToggleBtn.setAttribute('aria-pressed', String(appState.pushActive));
  els.pushToggleBtn.title = appState.pushActive
    ? 'Alerts & badges on — tap to turn off'
    : 'Enable agent alerts & Home Screen badges';
}

async function getSwRegistrationWithTimeout(timeoutMs = 3500) {
  if (!('serviceWorker' in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration().catch(() => null);
  if (existing && existing.active) return existing;
  return Promise.race([
    navigator.serviceWorker.ready.catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(existing || null), timeoutMs)),
  ]);
}

async function refreshPushSubscriptionState({ syncWithServer = false } = {}) {
  renderPushButton();
  if (!isWebPushAvailable()) return;
  try {
    const reg = await getSwRegistrationWithTimeout();
    if (!reg?.pushManager) return;
    const sub = await reg.pushManager.getSubscription();
    const granted = Notification.permission === 'granted';
    appState.pushActive = Boolean(sub && granted);
    appState.pushEndpoint = sub ? sub.endpoint : null;
    renderPushButton();

    if (sub && granted && syncWithServer && !appState.pushSyncedServer) {
      appState.pushSyncedServer = true;
      const cfg = await apiFetch('/api/push/config').catch(() => null);
      if (cfg?.publicKey) {
        const existingKeyRaw = sub.options?.applicationServerKey;
        const existingKeyB64 = existingKeyRaw
          ? uint8ArrayToBase64Url(new Uint8Array(existingKeyRaw))
          : null;
        if (existingKeyB64 && existingKeyB64 !== cfg.publicKey) {
          // Server VAPID key rotated; quietly re-subscribe with the new key
          await sub.unsubscribe().catch(() => {});
          const freshSub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(cfg.publicKey),
          });
          appState.pushEndpoint = freshSub.endpoint;
          await apiFetch('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify({ subscription: freshSub.toJSON() }),
          }).catch(() => {});
        } else {
          await apiFetch('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify({ subscription: sub.toJSON() }),
          }).catch(() => {});
        }
      }
      if (appState.snapshot) {
        syncAppBadge(appState.snapshot.badgeCount ?? 0);
      }
    }
  } catch {
    // Non-fatal push capability probe error
  }
}

function openPendingTargetIfReady(snapshot) {
  const target = appState.pendingOpenTarget;
  if (!target || !snapshot?.workspaces?.length || !isSessionLive()) return;
  let ws = null;
  if (target.workspace) {
    ws = snapshot.workspaces.find(
      (w) => w.ref === target.workspace || w.uuid === target.workspace
    );
  }
  if (!ws && target.surface) {
    ws = snapshot.workspaces.find((w) =>
      w.surfaces.some((s) => s.ref === target.surface || s.uuid === target.surface)
    );
  }
  if (!ws) return;
  appState.pendingOpenTarget = null;
  openWorkspace(ws, target.surface || undefined);
}

function renderSnapshot(snapshot, options = {}) {
  const fromCache = options.fromCache === true;
  if (!fromCache) {
    handleBridgeEpoch(snapshot.bridgeEpoch);
    updateBridgeVersion(snapshot.bridgeVersion);
  }
  appState.snapshot = snapshot;
  rebuildNotificationIndex(snapshot);
  appState.lastSyncAt = fromCache ? snapshot.timestamp || null : new Date().toISOString();

  renderHealthBanner(snapshot);
  renderCaffeinateButton(snapshot.caffeinate);
  if (!fromCache && snapshot.health?.cmuxReachable && !snapshot.staleSince) {
    if (connTelem.phase !== 'live') {
      const snapDelta = connTelem.readyAt ? Date.now() - connTelem.readyAt : null;
      recordConnEvent(
        'live',
        snapDelta !== null ? `First snapshot received (+${snapDelta}ms)` : 'Live snapshot received',
        'ok'
      );
      connTelem.lastReason = '';
      setConnPhase('live');
    }
    setConnection('ok', 'Live');
  } else if (!fromCache && snapshot.staleSince && connTelem.phase !== 'stale') {
    const why = snapshot.health?.error || 'cmux socket stale';
    recordConnEvent('stale', why, 'warn');
    setConnPhase('stale', { reason: why });
  }
  if (!fromCache) {
    syncAppBadge(snapshot.badgeCount ?? 0);
  }

  const changed = fromCache || snapshot.revision !== appState.lastRenderedRevision;
  if (changed) {
    appState.lastRenderedRevision = fromCache ? null : snapshot.revision;
    if (isDeckHidden()) {
      appState.rosterDirty = true;
    } else {
      renderTeamRoster(snapshot);
    }
    if (!fromCache && snapshot.health?.cmuxReachable) {
      saveCachedSnapshot(snapshot);
    }
  }

  if (appState.pendingOpenTarget && snapshot.workspaces?.length > 0) {
    openPendingTargetIfReady(snapshot);
  }

  if (appState.selectedSurface) {
    renderSurfaceHeader();
    syncControlLockState();
  }
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const TERM_TOKEN_RULES = [
  // Mini progress bar pairs (e.g. ━─────── or ███░░░░░)
  { cls: 'tk-bar-pair', pattern: '[━█]+[─░]+' },
  // Long inline box-drawing runs collapsed into a sleek short hairline tick
  { cls: 'tk-inline-rule', pattern: '[─━═]{6,}' },
  // Box-drawing / TUI chrome borders
  { cls: 'tk-chrome', pattern: '[─━│┃┌┐└┘├┤┬┴┼╭╮╰╯═║╔╗╚╝╠╣╦╩╬]+' },
  // Active Braille spinners (full non-blank Braille block U+2801..U+28FF)
  { cls: 'tk-spinner', pattern: '[\\u2801-\\u28FF]' },
  // Progress / context meter blocks (e.g. ■■■■□ or ▪▪▪▫)
  { cls: 'tk-meter', pattern: '[■□▪▫█▓░]{3,}' },
  // Quiet parenthetical keybind hints (e.g. (ctrl+o to expand), (esc to interrupt))
  {
    cls: 'tk-hint',
    pattern: '\\((?:ctrl\\+[a-z]|esc|tab|enter|shift\\+[a-z]+)\\s+to\\s+[^)\\n]{2,32}\\)',
  },

  // Major AI models (most specific first)
  {
    cls: 'tk-model-neon',
    pattern:
      '(?<![A-Za-z0-9_])gemini[\\s-]*4(?:\\.\\d+)?[\\s-]*neon(?![A-Za-z0-9_])|(?<=[◆◇●•]\\s)neon(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-carbon',
    pattern:
      '(?<![A-Za-z0-9_])gemini[\\s-]*4(?:\\.\\d+)?[\\s-]*carbon(?![A-Za-z0-9_])|(?<=[◆◇●•]\\s)carbon(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gemini-flash',
    pattern:
      '(?<![A-Za-z0-9_])gemini(?:[\\s-]*\\d+(?:\\.\\d+)?)?[\\s-]*flash(?:[\\s-]*(?:lite|preview|exp|thinking|latest))?(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gemini',
    pattern:
      '(?<![A-Za-z0-9_])(?:gemini(?:[\\s-]*\\d+(?:\\.\\d+)?)?[\\s-]*(?:hydrogen|ultra|pro|nano|thinking|live|preview|exp)(?:[\\s-]*(?:preview|exp|latest))?|gemini[\\s-]*\\d+(?:\\.\\d+)?|gemma[\\s-]*\\d+(?:\\.\\d+)?(?:[\\s-]*(?:it|pt|\\d+b))?|antigravity)(?![A-Za-z0-9_])|(?<=[◆◇●•]\\s)hydrogen(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-opus',
    pattern:
      '(?<![A-Za-z0-9_])(?:claude(?:[\\s-]*\\d+(?:\\.\\d+)?)?[\\s-]*opus(?:[\\s-]*\\d+(?:[.-]\\d+)?)?|opus[\\s-]*\\d+(?:[.-]\\d+)?)(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-claude',
    pattern:
      '(?<![A-Za-z0-9_])(?:claude(?:[\\s-]*\\d+(?:\\.\\d+)?)?[\\s-]*(?:sonnet|haiku)(?:[\\s-]*\\d+(?:[.-]\\d+)?)?|(?:sonnet|haiku)[\\s-]*\\d+(?:[.-]\\d+)?|claude[\\s-]*(?:code|\\d+(?:\\.\\d+)?))(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gpt-flagship',
    pattern:
      '(?<![A-Za-z0-9_])(?:gpt[\\s-]*6(?:\\.\\d+)?[\\s-]*astra|gpt[\\s-]*5(?:\\.\\d+)?(?:[\\s-]*(?:codex|pro|turbo|max|preview))?|o[134][\\s-]*pro)(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gpt',
    pattern:
      '(?<![A-Za-z0-9_])(?:gpt[\\s-]*6(?:\\.\\d+)?[\\s-]*sol|gpt[\\s-]*\\d+(?:\\.\\d+)?(?:o)?(?:[\\s-]*(?:codex|turbo|mini|nano|preview))?|chatgpt[\\s-]*4o|codex(?:[\\s-]*(?:mini|max|cli|\\d+(?:\\.\\d+)?))?|o[134][\\s-]*(?:mini|preview))(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gpt',
    pattern: '(?<![A-Za-z0-9_./\\\\-])o[134](?![A-Za-z0-9_./\\\\-])',
    exactRe: /^o[134]$/,
  },
  {
    cls: 'tk-model-deepseek',
    pattern:
      '(?<![A-Za-z0-9_])deepseek(?:[\\s-]*(?:r\\d+(?:\\.\\d+)?|v\\d+(?:\\.\\d+)?|coder|chat|reasoner)(?:[\\s-]*(?:distill|lite|zero|\\d+b))?)?(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-qwen',
    pattern:
      '(?<![A-Za-z0-9_])(?:qwen[\\s-]*\\d+(?:\\.\\d+)?(?:[\\s-]*(?:coder|max|plus|turbo|omni|vl|math|instruct|thinking|\\d+b))?|qwq(?:[\\s-]*\\d+b)?)(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-llama',
    pattern:
      '(?<![A-Za-z0-9_])llama[\\s-]*\\d+(?:\\.\\d+)?(?:[\\s-]*(?:maverick|scout|behemoth|nemotron|instruct|vision|\\d+b))?(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-grok',
    pattern:
      '(?<![A-Za-z0-9_])grok[\\s-]*\\d+(?:\\.\\d+)?(?:[\\s-]*(?:mini|fast|code|heavy|beta|vision))?(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-mistral',
    pattern:
      '(?<![A-Za-z0-9_])(?:mistral|mixtral|codestral|devstral|ministral)(?:[\\s-]*(?:large|medium|small|nemo|latest|\\d+(?:\\.\\d+)?|\\d+x\\d+b))?(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-other',
    pattern:
      '(?<![A-Za-z0-9_])(?:kimi[\\s-]*k\\d+(?:\\.\\d+)?(?:[\\s-]*(?:instruct|thinking))?|glm[\\s-]*\\d+(?:\\.\\d+)?(?:[\\s-]*(?:air|flash|plus|v))?|minimax[\\s-]*(?:m\\d+(?:\\.\\d+)?|text-\\d+))(?![A-Za-z0-9_])',
  },

  // Effort, Mode & Automation keywords
  {
    cls: 'tk-effort-xhigh',
    pattern: '(?<![A-Za-z0-9_./\\\\])(?:xhigh|x-high|extra-high|max[\\s-]effort)(?![A-Za-z0-9_./\\\\])',
  },
  {
    cls: 'tk-effort-high',
    pattern: '(?<![A-Za-z0-9_./\\\\])high(?![A-Za-z0-9_./\\\\])',
  },
  {
    cls: 'tk-effort-medium',
    pattern: '(?<![A-Za-z0-9_./\\\\])(?:medium|balanced)(?![A-Za-z0-9_./\\\\])',
  },
  {
    cls: 'tk-effort-low',
    pattern: '(?<![A-Za-z0-9_./\\\\])(?:low|minimal|fast)(?![A-Za-z0-9_./\\\\])',
  },
  {
    cls: 'tk-mode-yolo',
    pattern:
      '(?<![A-Za-z0-9_./\\\\])(?:yolo|bypass[\\s-]permissions|dangerously-skip-permissions|sandbox[\\s-]off)(?![A-Za-z0-9_./\\\\])',
  },
  {
    cls: 'tk-mode-auto',
    pattern:
      '(?<![A-Za-z0-9_./\\\\])(?:full-auto|auto-accept|auto-edit|auto-approve|accept[\\s-]edits|auto)(?![A-Za-z0-9_./\\\\])',
  },
  {
    cls: 'tk-mode-plan',
    pattern:
      '(?<![A-Za-z0-9_./\\\\])(?:plan[\\s-]mode|extended[\\s-]thinking|thinking|reasoning|swarm|boost|plan)(?![A-Za-z0-9_./\\\\])',
  },

  // Slash commands
  {
    cls: 'tk-cmd',
    pattern:
      '(?<=^|[\\s(])\\/(?:plan|swarm|model|compact|goal|boost|diff|clear|review|help|cost|status|resume|quit|exit|grill-me|teamwork|learn|schedule|browser|artifact)(?![A-Za-z0-9_/-])',
  },

  // Status glyphs & uppercase outcome badges
  {
    cls: 'tk-status-ok',
    pattern: '[✔✓✅]|(?<![A-Za-z0-9_./\\\\])(?:PASS(?:ED)?|SUCCESS|SUCCEEDED)(?![A-Za-z0-9_./\\\\])',
    exactRe: /^(?:[✔✓✅]|PASS(?:ED)?|SUCCESS|SUCCEEDED)$/,
  },
  {
    cls: 'tk-status-err',
    pattern:
      '[✖✗✘❌]|(?<![A-Za-z0-9_./\\\\])(?:\\d+\\s+failed|FAIL(?:ED)?|ERROR|ERR!|FATAL|PANIC|EXCEPTION|REJECTED|(?:[A-Z][a-z]+Error|Error|Failed)(?=:))(?![A-Za-z0-9_./\\\\])',
    exactRe: /^(?:[✖✗✘❌]|\d+\s+failed|FAIL(?:ED)?|ERROR|ERR!|FATAL|PANIC|EXCEPTION|REJECTED|[A-Z][a-z]+Error|Error|Failed)$/,
  },
  {
    cls: 'tk-status-warn',
    pattern:
      '[⚠]|(?<![A-Za-z0-9_./\\\\])(?:WARN(?:ING)?|DEPRECATED|TIMEOUT|STALLED|Warning(?=:))(?![A-Za-z0-9_./\\\\])',
    exactRe: /^(?:[⚠]|WARN(?:ING)?|DEPRECATED|TIMEOUT|STALLED|Warning)$/,
  },
];

const TERM_MASTER_RE = new RegExp(
  TERM_TOKEN_RULES.map((r) => `(${r.pattern})`).join('|'),
  'gi'
);

function highlightTerminalLine(line) {
  let out = '';
  let lastIdx = 0;
  TERM_MASTER_RE.lastIndex = 0;

  let match;
  while ((match = TERM_MASTER_RE.exec(line)) !== null) {
    if (match.index > lastIdx) {
      out += escapeHtml(line.slice(lastIdx, match.index));
    }
    const token = match[0];
    let cls = null;
    for (let i = 0; i < TERM_TOKEN_RULES.length; i++) {
      if (match[i + 1] !== undefined) {
        const rule = TERM_TOKEN_RULES[i];
        if (!rule.exactRe || rule.exactRe.test(token)) {
          cls = rule.cls;
        }
        break;
      }
    }
    if (cls === 'tk-inline-rule') {
      out += '<span class="tk-inline-rule" aria-hidden="true"></span>';
    } else if (cls === 'tk-bar-pair') {
      const splitAt = token.search(/[─░]/);
      const fill = splitAt >= 0 ? token.slice(0, splitAt) : token;
      const empty = splitAt >= 0 ? token.slice(splitAt) : '';
      out += `<span class="tk-bar-fill">${escapeHtml(fill)}</span><span class="tk-bar-empty">${escapeHtml(empty)}</span>`;
    } else {
      out += cls ? `<span class="${cls}">${escapeHtml(token)}</span>` : escapeHtml(token);
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < line.length) {
    out += escapeHtml(line.slice(lastIdx));
  }
  return out;
}

const TERM_RULE_LINE_RE = /^\s*[─━═\-–—_=]{6,}\s*$/;
const TERM_STATUSBAR_RE = /^(\s*[●◆◇•]\s+.+?)\s{6,}(\S.*)$/;
const TERM_STATUSBAR_KEYWORD_RE = /(?:\/model|auto|plan|yolo|[■□▪▫]|%|Neon|Carbon|Hydrogen|Claude|GPT|Gemini)/i;
const TERM_STATUSBAR_LEAD_RE = /^\s*[●◆◇•]\s+/;
const TERM_STATUSBAR_RIGHT_CONT_RE = /(?:%|━|─{3,}|\b(?:main|master|dev|ctx|tok)\b|\s[·•]\s)/i;
const TERM_EMPTY_PROMPT_RE = /^\s*[>❯]\s*$/;
const TERM_SHORTCUT_HINT_LINE_RE =
  /^\s*(?:type\s+)?\?\s+for\s+shortcuts(?:\s*(?:[·•|]\s*[^│\n]{1,40})?)?\s*$/i;
const TERM_SHORTCUT_WITH_RIGHT_RE = /^\s*(?:type\s+)?\?\s+for\s+shortcuts\s{4,}(\S.*)$/i;
const TERM_PROMPT_LINE_RE = /^(\s*)([>❯])(?:\s+(.*)|$)$/;
const TERM_HOLLOW_DOT_RE = /^(\s*(?:[└├│]\s*)?)([○◯])(\s+)(.*)$/;
const TERM_SOLID_DOT_RE = /^(\s*(?:[└├│]\s*)?)([●•⏺])(\s+)(.*)$/;
const TERM_SPINNER_LINE_RE = /^(\s*)([\u2801-\u28FF])(\s+)(.*)$/;
const TERM_DIAMOND_LINE_RE = /^(\s*)([◆◇])(\s+)(.*)$/;
const TERM_DISCLOSURE_RE = /^(\s*)([▸▹▶])(\s+)(.*)$/;
const TERM_COLLAPSED_META_RE = /^\s*(?:…|\.\.\.)\s*\d+\s+more\b/i;

const BULLET_VERB_CLASSIFIERS = [
  {
    lineClass: 'term-line-bullet term-line-act-edit',
    dotClass: 'tk-dot-edit',
    verbRe: /^((?:Edited|Wrote|Created|Updated|Modified|Patched|Deleted|Removed|Saved|Applied|Fixed)\b[^(\n]*?(?=\s*\(|$))/i,
  },
  {
    lineClass: 'term-line-bullet term-line-act-run',
    dotClass: 'tk-dot-run',
    verbRe: /^((?:Ran|Running|Bash|Exec|Executed|Command|Shell|Tested|Built)\b)/i,
  },
  {
    lineClass: 'term-line-bullet term-line-act-read',
    dotClass: 'tk-dot-read',
    verbRe: /^((?:Explored|Read|Reading|Searched|Searching|Grep|Glob|Listed|Found|Inspected|Viewed|Fetched|Checked)\b[^(\n]*?(?=\s*\(|$))/i,
  },
  {
    lineClass: 'term-line-bullet term-line-act-agent',
    dotClass: 'tk-dot-agent',
    verbRe: /^((?:Agent|Subagent|Swarm|Task|Spawned|Delegated)\b(?:\([^)\n]{1,64}\))?)/i,
  },
  {
    lineClass: 'term-line-bullet term-line-act-err',
    dotClass: 'tk-dot-err',
    verbRe: /^((?:Failed|Error|Aborted|Timed out)\b)/i,
  },
];

function collapseStatusSpaces(text) {
  return text.trim().replace(/\s{2,}/g, ' ');
}

function stripShortcutHintSegment(text) {
  return (text || '')
    .replace(/(?:^|\s*[·•|]\s*)(?:type\s+)?\?\s+for\s+shortcuts\b/gi, '')
    .replace(/^\s*[·•|]\s*|\s*[·•|]\s*$/g, '')
    .trim();
}

function buildStatusbarInnerHtml(leftRaw, rightRaw) {
  const leftTrimmed = collapseStatusSpaces(stripShortcutHintSegment(leftRaw || ''));
  const rightTrimmed = collapseStatusSpaces(stripShortcutHintSegment(rightRaw || ''));
  if (!leftTrimmed && !rightTrimmed) return '';
  if (!leftTrimmed) {
    return `<span class="term-sb-right">${highlightTerminalLine(rightTrimmed)}</span>`;
  }
  const leadDot = leftTrimmed.match(/^([●◆◇•])(\s+)(.*)$/);
  const leftHtml = leadDot
    ? `<span class="tk-diamond">${escapeHtml(leadDot[1])}</span>${escapeHtml(leadDot[2])}${highlightTerminalLine(leftTrimmed).slice(escapeHtml(leadDot[1]).length + escapeHtml(leadDot[2]).length)}`
    : highlightTerminalLine(leftTrimmed);
  if (!rightTrimmed) {
    return `<span class="term-sb-left">${leftHtml}</span>`;
  }
  return `<span class="term-sb-left">${leftHtml}</span><span class="term-sb-right">${highlightTerminalLine(rightTrimmed)}</span>`;
}

function extractTerminalFooterChrome(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { statusHtml: '', hiddenIndices: [] };
  }

  const hidden = new Set();
  let statusHtml = '';
  let sawShortcutHint = false;

  let i = lines.length - 1;
  while (i >= 0 && lines[i].trim() === '') i--;
  if (i < 0) {
    return { statusHtml: '', hiddenIndices: [] };
  }
  const lastNonEmpty = i;

  const consumeShortcutHintLines = () => {
    let consumed = false;
    while (i >= 0) {
      const line = lines[i];
      if (TERM_SHORTCUT_HINT_LINE_RE.test(line)) {
        hidden.add(i);
        sawShortcutHint = true;
        consumed = true;
        i--;
        while (i >= 0 && lines[i].trim() === '') {
          hidden.add(i);
          i--;
        }
        continue;
      }
      const splitMatch = line.match(TERM_SHORTCUT_WITH_RIGHT_RE);
      if (splitMatch) {
        const rightOnly = collapseStatusSpaces(splitMatch[1]);
        if (!statusHtml && rightOnly && !TERM_SHORTCUT_HINT_LINE_RE.test(rightOnly)) {
          statusHtml = buildStatusbarInnerHtml('', rightOnly);
        }
        hidden.add(i);
        sawShortcutHint = true;
        consumed = true;
        i--;
        while (i >= 0 && lines[i].trim() === '') {
          hidden.add(i);
          i--;
        }
        continue;
      }
      break;
    }
    return consumed;
  };

  // 0. Strip trailing `? for shortcuts` hint line(s) sitting at the very bottom
  consumeShortcutHintLines();

  // 1. Detect trailing CLI status bar (1 wide line OR 2 wrapped lines on narrow PTYs)
  if (i >= 0) {
    const tailLine = lines[i];
    const wideMatch = tailLine.match(TERM_STATUSBAR_RE);
    if (wideMatch && TERM_STATUSBAR_KEYWORD_RE.test(tailLine)) {
      statusHtml = buildStatusbarInnerHtml(wideMatch[1], wideMatch[2]);
      hidden.add(i);
      i--;
    } else if (
      i >= 1 &&
      TERM_STATUSBAR_LEAD_RE.test(lines[i - 1]) &&
      TERM_STATUSBAR_KEYWORD_RE.test(lines[i - 1]) &&
      tailLine.trim().length <= 96 &&
      !TERM_RULE_LINE_RE.test(tailLine) &&
      !TERM_PROMPT_LINE_RE.test(tailLine) &&
      !TERM_STATUSBAR_LEAD_RE.test(tailLine) &&
      TERM_STATUSBAR_RIGHT_CONT_RE.test(tailLine)
    ) {
      statusHtml = buildStatusbarInnerHtml(lines[i - 1], tailLine);
      hidden.add(i);
      hidden.add(i - 1);
      i -= 2;
    } else if (
      TERM_STATUSBAR_LEAD_RE.test(tailLine) &&
      /(?:\/model|[■□▪▫]{3,})/i.test(tailLine) &&
      tailLine.trim().length <= 84
    ) {
      statusHtml = buildStatusbarInnerHtml(tailLine, '');
      hidden.add(i);
      i--;
    }
  }

  // Track blanks (and any `? for shortcuts` line) between status bar and prompt chrome
  const blanksAfterPrompt = [];
  while (i >= 0 && lines[i].trim() === '') {
    blanksAfterPrompt.push(i);
    i--;
  }
  if (consumeShortcutHintLines()) {
    for (const idx of blanksAfterPrompt) hidden.add(idx);
    blanksAfterPrompt.length = 0;
  }

  // 2. Detect redundant empty CLI prompt box (`───` / `>` / `───`) above the status bar
  let scan = i;
  const bottomRules = [];
  while (scan >= 0 && TERM_RULE_LINE_RE.test(lines[scan]) && bottomRules.length < 2) {
    bottomRules.push(scan);
    scan--;
  }
  const blanksBetweenBottomRuleAndPrompt = [];
  while (scan >= 0 && lines[scan].trim() === '' && blanksBetweenBottomRuleAndPrompt.length < 2) {
    blanksBetweenBottomRuleAndPrompt.push(scan);
    scan--;
  }

  if (scan >= 0 && TERM_EMPTY_PROMPT_RE.test(lines[scan])) {
    const promptIdx = scan;
    scan--;
    const blanksAbovePrompt = [];
    while (scan >= 0 && lines[scan].trim() === '' && blanksAbovePrompt.length < 2) {
      blanksAbovePrompt.push(scan);
      scan--;
    }
    const topRules = [];
    while (scan >= 0 && TERM_RULE_LINE_RE.test(lines[scan]) && topRules.length < 2) {
      topRules.push(scan);
      scan--;
    }

    // Only collapse empty prompt when flanked by CLI rules or paired with detected footer chrome
    // so plain shell prompts (`zsh` / `bash`) stay visible.
    if (statusHtml || sawShortcutHint || bottomRules.length > 0 || topRules.length > 0) {
      for (const idx of blanksAfterPrompt) hidden.add(idx);
      for (const idx of bottomRules) hidden.add(idx);
      for (const idx of blanksBetweenBottomRuleAndPrompt) hidden.add(idx);
      hidden.add(promptIdx);
      for (const idx of blanksAbovePrompt) hidden.add(idx);
      for (const idx of topRules) hidden.add(idx);
      // Trim any shortcut hint or blank line directly above the hidden prompt block
      while (scan >= 0 && (lines[scan].trim() === '' || TERM_SHORTCUT_HINT_LINE_RE.test(lines[scan]))) {
        hidden.add(scan);
        scan--;
      }
    }
  } else if (statusHtml || sawShortcutHint) {
    for (const idx of blanksAfterPrompt) hidden.add(idx);
  }

  // Hide trailing blank lines below the extracted chrome so no ghost gap sits above the composer
  if (hidden.size > 0) {
    for (let k = lastNonEmpty + 1; k < lines.length; k++) {
      hidden.add(k);
    }
  }

  return { statusHtml, hiddenIndices: Array.from(hidden) };
}

function clearDockedTerminalStatusbar() {
  for (const node of appState.dockedHiddenNodes) {
    node.classList?.remove('term-line-docked-hidden');
  }
  appState.dockedHiddenNodes = [];
  appState.lastDockedStatusHtml = '';
  if (els.terminalStatusbarDock) {
    els.terminalStatusbarDock.innerHTML = '';
    els.terminalStatusbarDock.classList.add('hidden');
  }
}

function syncTerminalFooterChrome() {
  for (const node of appState.dockedHiddenNodes) {
    node.classList?.remove('term-line-docked-hidden');
  }
  appState.dockedHiddenNodes = [];

  if (appState.terminalShowingPlaceholder || appState.terminalLines.length === 0) {
    clearDockedTerminalStatusbar();
    return;
  }

  const { statusHtml, hiddenIndices } = extractTerminalFooterChrome(appState.terminalLines);
  const childNodes = els.terminalOutput.childNodes;
  for (let k = 0; k < hiddenIndices.length; k++) {
    const node = childNodes[hiddenIndices[k]];
    if (node && node.classList) {
      node.classList.add('term-line-docked-hidden');
      appState.dockedHiddenNodes.push(node);
    }
  }

  if (els.terminalStatusbarDock) {
    if (statusHtml !== appState.lastDockedStatusHtml) {
      appState.lastDockedStatusHtml = statusHtml;
      els.terminalStatusbarDock.innerHTML = statusHtml;
    }
    els.terminalStatusbarDock.classList.toggle('hidden', !statusHtml);
  }
}

function renderSemanticTerminalLine(line) {
  // 1. Pure horizontal divider lines (collapse wrapped 120-col ASCII/box rules into one sleek hairline)
  if (TERM_RULE_LINE_RE.test(line)) {
    return {
      lineClass: 'term-line-rule',
      html: '<span class="term-rule" aria-hidden="true"></span>',
    };
  }

  // 1b. Wide-padded CLI footer status bar (e.g. `● Neon ▪▪▪▫ auto /model    ...    main · ━─── 17%`)
  const sbMatch = line.match(TERM_STATUSBAR_RE);
  if (sbMatch) {
    const [, leftRaw, rightRaw] = sbMatch;
    if (TERM_STATUSBAR_KEYWORD_RE.test(line)) {
      return {
        lineClass: 'term-line-statusbar',
        html: buildStatusbarInnerHtml(leftRaw, rightRaw),
      };
    }
  }

  // 2. User prompt lines (`> ...`, `❯ ...`, or standalone `>`)
  const promptMatch = line.match(TERM_PROMPT_LINE_RE);
  if (promptMatch) {
    const [, indent, caret, rest] = promptMatch;
    const restHtml = rest !== undefined ? ` ${highlightTerminalLine(rest)}` : '';
    return {
      lineClass: 'term-line-prompt',
      html: `${escapeHtml(indent)}<span class="tk-prompt-caret">${escapeHtml(caret)}</span>${restHtml}`,
    };
  }

  // 2b. Attachment / disclosure lines (`  ▸ 📎 1 image(s) ...`)
  const discMatch = line.match(TERM_DISCLOSURE_RE);
  if (discMatch) {
    const [, indent, tri, space, body] = discMatch;
    return {
      lineClass: 'term-line-meta',
      html: `${escapeHtml(indent)}<span class="tk-disclosure">${escapeHtml(tri)}</span>${escapeHtml(space)}${highlightTerminalLine(body)}`,
    };
  }

  // 3. Collapsed action summary (`... 14 more actions (...) ...`)
  if (TERM_COLLAPSED_META_RE.test(line)) {
    return {
      lineClass: 'term-line-meta',
      html: highlightTerminalLine(line),
    };
  }

  // 4. Hollow dot lines (`○ Thought for ...` or pending checklist steps `  ○ ...`)
  const hollowMatch = line.match(TERM_HOLLOW_DOT_RE);
  if (hollowMatch) {
    const [, prefix, dot, space, body] = hollowMatch;
    const isThought = /^(?:Thought\b|Thinking\b|Reasoned\b)/i.test(body);
    const prefixHtml = prefix ? highlightTerminalLine(prefix) : '';
    if (isThought) {
      const headMatch = body.match(/^((?:Thought|Thinking|Reasoned)(?:\s+for\s+[\w\s.]+?)?)(?=\s*\(|$)/i);
      const bodyHtml = headMatch
        ? `<span class="tk-thought-head">${escapeHtml(headMatch[1])}</span>${highlightTerminalLine(body.slice(headMatch[1].length))}`
        : highlightTerminalLine(body);
      return {
        lineClass: 'term-line-thought',
        html: `${prefixHtml}<span class="tk-dot tk-dot-thought">${escapeHtml(dot)}</span>${escapeHtml(space)}${bodyHtml}`,
      };
    }
    return {
      lineClass: 'term-line-step-pending',
      html: `${prefixHtml}<span class="tk-dot tk-dot-pending">${escapeHtml(dot)}</span>${escapeHtml(space)}${highlightTerminalLine(body)}`,
    };
  }

  // 5. Solid dot lines (`● Explored ...`, `● Ran ...`, `● Edited ...`, `● Agent(...)`, or completed steps `└ ● ...`)
  const solidMatch = line.match(TERM_SOLID_DOT_RE);
  if (solidMatch) {
    const [, prefix, dot, space, body] = solidMatch;
    const prefixHtml = prefix ? highlightTerminalLine(prefix) : '';
    for (const c of BULLET_VERB_CLASSIFIERS) {
      const vm = body.match(c.verbRe);
      if (vm) {
        const verb = vm[1];
        const tail = body.slice(verb.length);
        return {
          lineClass: c.lineClass,
          html: `${prefixHtml}<span class="tk-dot ${c.dotClass}">${escapeHtml(dot)}</span>${escapeHtml(space)}<span class="tk-act-verb">${highlightTerminalLine(verb)}</span>${highlightTerminalLine(tail)}`,
        };
      }
    }
    const isIndentedStep = prefix.length > 0;
    return {
      lineClass: isIndentedStep ? 'term-line-step-done' : 'term-line-bullet term-line-act-default',
      html: `${prefixHtml}<span class="tk-dot ${isIndentedStep ? 'tk-dot-edit' : 'tk-dot-default'}">${escapeHtml(dot)}</span>${escapeHtml(space)}${highlightTerminalLine(body)}`,
    };
  }

  // 6. Active spinner / step progress lines (`⢸ 0/5 steps · Editing files...`)
  const spinnerMatch = line.match(TERM_SPINNER_LINE_RE);
  if (spinnerMatch) {
    const [, indent, spin, space, body] = spinnerMatch;
    const stepMatch = body.match(/^(\d+\/\d+\s+steps\b)/i);
    const bodyHtml = stepMatch
      ? `<span class="tk-step-ratio">${escapeHtml(stepMatch[1])}</span>${highlightTerminalLine(body.slice(stepMatch[1].length))}`
      : highlightTerminalLine(body);
    return {
      lineClass: 'term-line-progress',
      html: `${escapeHtml(indent)}<span class="tk-spinner">${escapeHtml(spin)}</span>${escapeHtml(space)}${bodyHtml}`,
    };
  }

  // 7. Diamond status bar line (`◆ Neon  ■■■■□  auto  /model`)
  const diamondMatch = line.match(TERM_DIAMOND_LINE_RE);
  if (diamondMatch) {
    const [, indent, diamond, space, body] = diamondMatch;
    return {
      lineClass: 'term-line-status',
      html: `${escapeHtml(indent)}<span class="tk-diamond">${escapeHtml(diamond)}</span>${escapeHtml(space)}${highlightTerminalLine(`${diamond}${space}${body}`).slice(escapeHtml(diamond).length + escapeHtml(space).length)}`,
    };
  }

  return { lineClass: '', html: highlightTerminalLine(line) };
}

function renderSingleTerminalLine(rawLine, inDiffHunk) {
  const line = rawLine.trimEnd();
  const key = `${inDiffHunk ? '1' : '0'}\0${line}`;
  const cached = highlightLineCache.get(key);
  if (cached) return cached;

  let html;
  let lineClass = '';
  let nextInDiff = inDiffHunk;
  if (/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/.test(line)) {
    nextInDiff = true;
    html = `<span class="tk-diff-hunk">${escapeHtml(line)}</span>`;
  } else if (/^(?:diff --git |index [0-9a-f]{7,}\.\.|--- [ab]\/|\+\+\+ [ab]\/)/.test(line)) {
    nextInDiff = false;
    html = `<span class="tk-diff-hunk">${escapeHtml(line)}</span>`;
  } else if (inDiffHunk) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      html = `<span class="tk-diff-add">${highlightTerminalLine(line)}</span>`;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      html = `<span class="tk-diff-del">${highlightTerminalLine(line)}</span>`;
    } else {
      if (line === '' || /^[❯>$│╭╰┌└─━]/.test(line)) {
        nextInDiff = false;
      }
      const sem = renderSemanticTerminalLine(line);
      lineClass = sem.lineClass;
      html = sem.html;
    }
  } else {
    const sem = renderSemanticTerminalLine(line);
    lineClass = sem.lineClass;
    html = sem.html;
  }

  const entry = { html, lineClass, nextInDiff };
  if (highlightLineCache.size >= HIGHLIGHT_CACHE_MAX) {
    const oldest = highlightLineCache.keys().next().value;
    if (oldest !== undefined) highlightLineCache.delete(oldest);
  }
  highlightLineCache.set(key, entry);
  return entry;
}

function createTerminalLineNode(rendered) {
  const div = document.createElement('div');
  div.className = rendered.lineClass ? `term-line ${rendered.lineClass}` : 'term-line';
  if (rendered.html) {
    div.innerHTML = rendered.html;
  }
  return div;
}

function stopTerminalLoading() {
  if (appState.loadingQuipTimer !== null) {
    clearInterval(appState.loadingQuipTimer);
    appState.loadingQuipTimer = null;
  }
  if (appState.loadingSpinnerTimer !== null) {
    clearInterval(appState.loadingSpinnerTimer);
    appState.loadingSpinnerTimer = null;
  }
  if (appState.screenLoadRetryTimer !== null) {
    clearTimeout(appState.screenLoadRetryTimer);
    appState.screenLoadRetryTimer = null;
  }
}

function showTerminalLoading(contextLabel) {
  resetTerminalDom('');
  const wrap = document.createElement('div');
  wrap.className = 'term-loading';

  const row = document.createElement('div');
  row.className = 'term-loading-row';

  const spinner = document.createElement('span');
  spinner.className = 'term-loading-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  let spinIdx = 0;
  spinner.textContent = LOADING_SPINNER_FRAMES[0];

  let quipIdx = Math.floor(Math.random() * TERMINAL_LOADING_QUIPS.length);
  const msg = document.createElement('span');
  msg.className = 'term-loading-msg';
  msg.textContent = TERMINAL_LOADING_QUIPS[quipIdx];

  row.append(spinner, msg);
  wrap.append(row);

  if (contextLabel) {
    const sub = document.createElement('div');
    sub.className = 'term-loading-sub';
    sub.textContent = contextLabel;
    wrap.append(sub);
  }

  const skel = document.createElement('div');
  skel.className = 'term-loading-skeleton';
  skel.setAttribute('aria-hidden', 'true');
  for (const w of ['72%', '90%', '54%']) {
    const bar = document.createElement('span');
    bar.className = 'term-loading-bar';
    bar.style.width = w;
    skel.append(bar);
  }
  wrap.append(skel);

  els.terminalOutput.replaceChildren(wrap);

  appState.loadingSpinnerTimer = setInterval(() => {
    spinIdx = (spinIdx + 1) % LOADING_SPINNER_FRAMES.length;
    spinner.textContent = LOADING_SPINNER_FRAMES[spinIdx];
  }, 90);

  appState.loadingQuipTimer = setInterval(() => {
    quipIdx = (quipIdx + 1) % TERMINAL_LOADING_QUIPS.length;
    msg.classList.add('is-swapping');
    setTimeout(() => {
      if (!appState.terminalShowingPlaceholder) return;
      msg.textContent = TERMINAL_LOADING_QUIPS[quipIdx];
      msg.classList.remove('is-swapping');
    }, 160);
  }, 1550);

  // Safety retry if initial screen push was dropped or delayed (e.g. half-open SSE pipe)
  const targetGen = appState.selectionGen;
  const targetSurface = appState.selectedSurface;
  appState.screenLoadRetryTimer = setTimeout(() => {
    appState.screenLoadRetryTimer = null;
    if (
      document.hidden ||
      !appState.terminalShowingPlaceholder ||
      appState.screenConfirmedFor ||
      appState.selectionGen !== targetGen ||
      appState.selectedSurface !== targetSurface
    ) {
      return;
    }
    // Always fetch directly over HTTP so the terminal renders even if SSE is stalled
    void fetchScreenOnce();
    if (
      appState.eventSource &&
      appState.eventSource.readyState === EventSource.OPEN &&
      appState.sseClientId
    ) {
      // Probe SSE liveness so a half-open pipe reconnects in ~2.5s instead of waiting 38s
      void verifyQuickResumeLiveness(appState.sseGen);
    }
  }, 2200);
}

function cacheSurfaceLines(surfaceKey, lines) {
  if (!surfaceKey || !Array.isArray(lines) || lines.length === 0) return;
  if (surfaceScreenCache.has(surfaceKey)) {
    surfaceScreenCache.delete(surfaceKey);
  } else if (surfaceScreenCache.size >= SURFACE_SCREEN_CACHE_MAX) {
    const oldest = surfaceScreenCache.keys().next().value;
    if (oldest !== undefined) surfaceScreenCache.delete(oldest);
  }
  surfaceScreenCache.set(surfaceKey, lines.slice());
}

const WAVE_NEIGHBORS = {
  a: 'eoau', b: 'hdkl', c: 'oeas', d: 'btlh', e: 'aoiu',
  f: 'tlir', g: 'qpyj', h: 'bknl', i: 'letr', j: 'iygl',
  k: 'hbtd', l: 'tifd', m: 'nwru', n: 'mruv', o: 'eacu',
  p: 'qgbh', q: 'pgob', r: 'nsvt', s: 'crea', t: 'fldr',
  u: 'nvoe', v: 'uwrn', w: 'mvun', x: 'scvr', y: 'vuig', z: 'scer',
};
const WAVE_ZH_POOL =
  '思辨理知观象道言义实真明度界律势合流变静动心意物形序法境微深远近自然生机本源脉络清晰温和长久';

function waveNeighborGlyph(ch, seed) {
  const lower = ch.toLowerCase();
  const pool = WAVE_NEIGHBORS[lower];
  if (pool) {
    const pick = pool[((0x9e3779b1 * seed) >>> 0) % pool.length];
    return ch !== lower ? pick.toUpperCase() : pick;
  }
  if (/^[0-9]$/.test(ch)) {
    const n = ch.charCodeAt(0) - 48;
    const offsets = [-2, -1, 1, 2];
    const delta = offsets[((0x9e3779b1 * seed) >>> 0) % offsets.length];
    return String((n + delta + 10) % 10);
  }
  if (/^[\u4e00-\u9fff]$/.test(ch)) {
    const base = (7 * ch.charCodeAt(0)) % WAVE_ZH_POOL.length;
    const shift = ((0x9e3779b1 * seed) >>> 0) % 4;
    const pick = WAVE_ZH_POOL[(base + shift) % WAVE_ZH_POOL.length];
    return pick === ch ? WAVE_ZH_POOL[(base + shift + 1) % WAVE_ZH_POOL.length] : pick;
  }
  return ch;
}

function isChurnOnlyLineUpdate(oldRaw, newRaw, lineClass) {
  if (lineClass && lineClass.includes('term-line-statusbar')) return true;
  if (typeof oldRaw !== 'string') return false;
  const stripDynamic = (s) =>
    s
      .trimEnd()
      .replace(/[\u2801-\u28FF]/g, '')
      .replace(/\b(?:\d+(?:\.\d+)?(?:ms|[smhd]))+\b/gi, '')
      .replace(/\b\d+(?:\.\d+)?%?/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const a = stripDynamic(oldRaw);
  const b = stripDynamic(newRaw);
  return a.length > 0 && a === b;
}

function renderWaveLineHtml(chars, prefixLen, localP, tick) {
  const total = chars.length;
  const animCount = Math.max(1, total - prefixLen);
  const visEnd = Math.min(total, prefixLen + Math.max(1, Math.round(animCount * localP)));
  const waveBand = Math.max(4, Math.min(12, Math.ceil(animCount * 0.28)));
  const settledEnd = Math.max(prefixLen, visEnd - waveBand);

  let html = '';
  if (settledEnd > 0) {
    html += escapeHtml(chars.slice(0, settledEnd).join(''));
  }

  let runText = '';
  let runPSum = 0;
  let runCount = 0;
  const flushRun = () => {
    if (!runText) return;
    const avgP = runCount > 0 ? runPSum / runCount : 1;
    const inv = 1 - avgP;
    const yPct = Math.round(52 * inv);
    const op = (0.3 + 0.7 * avgP).toFixed(2);
    html += `<span class="term-wave-clip"><span class="term-wave-rise" style="transform:translate3d(0,${yPct}%,0);opacity:${op}">${escapeHtml(runText)}</span></span>`;
    runText = '';
    runPSum = 0;
    runCount = 0;
  };

  for (let k = settledEnd; k < visEnd; k++) {
    const ch = chars[k];
    if (/^\s+$/.test(ch)) {
      flushRun();
      html += escapeHtml(ch);
      continue;
    }
    const charP = Math.max(0, Math.min(1, (visEnd - k) / waveBand));
    const displayCh = charP >= 0.62 ? ch : waveNeighborGlyph(ch, 13 * k + 5 * tick);
    runText += displayCh;
    runPSum += charP;
    runCount += 1;
    // Split every 2 chars in the active front so the rise wave curves smoothly across the tip
    if (runCount >= 2) flushRun();
  }
  flushRun();
  return html;
}

function flushTerminalWave() {
  if (appState.terminalWaveRafId !== null) {
    cancelAnimationFrame(appState.terminalWaveRafId);
    appState.terminalWaveRafId = null;
  }
  const entries = appState.terminalWaveEntries;
  appState.terminalWaveEntries = null;
  if (!entries) return;
  for (const entry of entries) {
    entry.node.classList.remove('is-wave-unreached');
    if (!entry.settled) {
      entry.node.innerHTML = entry.finalHtml;
      entry.settled = true;
    }
  }
}

function startTerminalWaveReveal(entries) {
  if (!entries || entries.length === 0) return;
  if (
    document.hidden ||
    (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  ) {
    return;
  }

  flushTerminalWave();

  // Cap large bursts: smoothly glide older lines and run full wave on the bottom 16 visible lines
  let activeEntries = entries;
  if (entries.length > 20) {
    const splitAt = entries.length - 16;
    for (let i = 0; i < splitAt; i++) {
      entries[i].node.classList.add('is-wave-glide');
    }
    activeEntries = entries.slice(splitAt);
  }

  let cursor = 0;
  let totalAnimChars = 0;
  for (let i = 0; i < activeEntries.length; i++) {
    const entry = activeEntries[i];
    const animLen = entry.isStructural
      ? 6
      : Math.max(4, entry.chars.length - entry.prefixLen);
    // Overlap adjacent lines slightly so multi-line blocks flow as one connected wave
    const overlap = i === 0 ? 0 : Math.min(10, Math.floor(animLen * 0.35));
    const spanStart = Math.max(0, cursor - overlap);
    const spanEnd = spanStart + animLen;
    entry.spanStart = spanStart;
    entry.spanEnd = spanEnd;
    entry.settled = false;
    entry.lastKey = '';
    cursor = spanEnd + 3;
    totalAnimChars += animLen;

    if (entry.prefixLen === 0) {
      entry.node.classList.add('is-wave-unreached');
      entry.node.textContent = '';
    } else {
      entry.node.textContent = entry.chars.slice(0, entry.prefixLen).join('');
    }
  }

  const totalSpan = Math.max(1, cursor);
  const durationMs = Math.min(
    780,
    Math.max(240, 210 + totalAnimChars * 1.1 + activeEntries.length * 22)
  );
  const startedAt = performance.now();
  appState.terminalWaveEntries = activeEntries;

  const step = (now) => {
    if (appState.terminalWaveEntries !== activeEntries) return;
    const elapsed = now - startedAt;
    const t = Math.min(1, elapsed / durationMs);
    if (t >= 1) {
      flushTerminalWave();
      if (appState.pinnedBottom) {
        els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
      }
      return;
    }

    const eased = 1 - Math.pow(1 - t, 2.1);
    const head = eased * totalSpan;
    const tick = Math.floor(elapsed / 44);
    let mutated = false;

    for (const entry of activeEntries) {
      if (entry.settled) continue;
      if (head <= entry.spanStart) continue;

      entry.node.classList.remove('is-wave-unreached');
      if (entry.isStructural) {
        entry.node.innerHTML = entry.finalHtml;
        entry.node.classList.add('is-wave-glide');
        entry.settled = true;
        mutated = true;
        continue;
      }

      if (head >= entry.spanEnd) {
        entry.node.innerHTML = entry.finalHtml;
        entry.settled = true;
        mutated = true;
        continue;
      }

      const localP = (head - entry.spanStart) / Math.max(1, entry.spanEnd - entry.spanStart);
      const frameKey = `${Math.floor(localP * 32)}:${tick}`;
      if (frameKey !== entry.lastKey) {
        entry.lastKey = frameKey;
        entry.node.innerHTML = renderWaveLineHtml(entry.chars, entry.prefixLen, localP, tick);
        mutated = true;
      }
    }

    if (mutated && appState.pinnedBottom) {
      els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
    }

    appState.terminalWaveRafId = requestAnimationFrame(step);
  };

  appState.terminalWaveRafId = requestAnimationFrame(step);
}

function resetTerminalDom(placeholderText) {
  flushTerminalWave();
  stopTerminalLoading();
  if (appState.terminalRafId !== null) {
    cancelAnimationFrame(appState.terminalRafId);
    appState.terminalRafId = null;
  }
  appState.screenText = '';
  appState.terminalLines = [];
  appState.renderedTerminalLines = [];
  appState.terminalLineMeta = [];
  appState.pendingTerminalDirty = false;
  appState.pendingTerminalFullSync = false;
  appState.terminalShowingPlaceholder = true;
  clearDockedTerminalStatusbar();
  els.terminalOutput.textContent = placeholderText;
}

function applyDomSpliceOp(op, replacedOldLines = [], allowWave = false) {
  flushTerminalWave();
  if (appState.terminalShowingPlaceholder) {
    stopTerminalLoading();
    els.terminalOutput.textContent = '';
    appState.terminalShowingPlaceholder = false;
    appState.terminalLineMeta = [];
  }

  const dropHead = op.dropHead || 0;
  if (dropHead > 0) {
    const count = Math.min(dropHead, els.terminalOutput.childNodes.length);
    for (let i = 0; i < count; i++) {
      els.terminalOutput.firstChild?.remove();
    }
    appState.terminalLineMeta.splice(0, dropHead);
  }

  const start = op.start;
  const deleteCount = op.deleteCount;
  const insertLines = op.insertLines;

  // Remove replaced nodes in place
  for (let i = 0; i < deleteCount; i++) {
    const node = els.terminalOutput.childNodes[start];
    if (node) node.remove();
  }

  let inDiff = start > 0 && appState.terminalLineMeta[start - 1]
    ? appState.terminalLineMeta[start - 1].inDiffOut
    : false;

  const newMeta = new Array(insertLines.length);
  const frag = document.createDocumentFragment();
  const waveCandidates = [];

  for (let i = 0; i < insertLines.length; i++) {
    const rawLine = insertLines[i];
    const rendered = renderSingleTerminalLine(rawLine, inDiff);
    newMeta[i] = { inDiffIn: inDiff, inDiffOut: rendered.nextInDiff };
    inDiff = rendered.nextInDiff;
    const node = createTerminalLineNode(rendered);
    frag.append(node);

    if (allowWave) {
      const oldLine = i < replacedOldLines.length ? replacedOldLines[i] : undefined;
      const trimmedNew = rawLine.trimEnd();
      const trimmedOld = typeof oldLine === 'string' ? oldLine.trimEnd() : undefined;
      const isStructural =
        trimmedNew.length === 0 ||
        rendered.lineClass.includes('term-line-rule') ||
        rendered.lineClass.includes('term-line-statusbar');

      if (trimmedOld !== undefined && isChurnOnlyLineUpdate(trimmedOld, trimmedNew, rendered.lineClass)) {
        continue;
      }

      if (trimmedOld === undefined) {
        // Brand-new appended/inserted line
        waveCandidates.push({
          node,
          finalHtml: rendered.html,
          chars: Array.from(trimmedNew),
          prefixLen: 0,
          isStructural,
        });
      } else if (!isStructural && trimmedNew.startsWith(trimmedOld) && trimmedNew.length - trimmedOld.length >= 4) {
        // Existing line grew in place: stream only the newly arrived suffix
        waveCandidates.push({
          node,
          finalHtml: rendered.html,
          chars: Array.from(trimmedNew),
          prefixLen: Array.from(trimmedOld).length,
          isStructural: false,
        });
      } else if (!isStructural && trimmedNew.length > 0 && trimmedNew !== trimmedOld) {
        // Substantively replaced line (not spinner/timer churn)
        waveCandidates.push({
          node,
          finalHtml: rendered.html,
          chars: Array.from(trimmedNew),
          prefixLen: 0,
          isStructural: false,
        });
      }
    }
  }

  const anchor = els.terminalOutput.childNodes[start] || null;
  els.terminalOutput.insertBefore(frag, anchor);
  appState.terminalLineMeta.splice(start, deleteCount, ...newMeta);

  // Propagate diff-hunk state forward only until state converges (almost always 0 iterations)
  let idx = start + insertLines.length;
  while (idx < appState.terminalLineMeta.length) {
    const meta = appState.terminalLineMeta[idx];
    if (meta.inDiffIn === inDiff) break;
    const rawLine = appState.terminalLines[idx] ?? '';
    const rendered = renderSingleTerminalLine(rawLine, inDiff);
    appState.terminalLineMeta[idx] = { inDiffIn: inDiff, inDiffOut: rendered.nextInDiff };
    inDiff = rendered.nextInDiff;
    const node = els.terminalOutput.childNodes[idx];
    if (node) {
      node.className = rendered.lineClass ? `term-line ${rendered.lineClass}` : 'term-line';
      node.innerHTML = rendered.html;
    }
    idx++;
  }

  if (allowWave && waveCandidates.length > 0) {
    startTerminalWaveReveal(waveCandidates);
  }
}

function rebuildAllTerminalDom() {
  flushTerminalWave();
  stopTerminalLoading();
  const lines = appState.terminalLines;
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) {
    appState.terminalShowingPlaceholder = true;
    appState.terminalLineMeta = [];
    appState.renderedTerminalLines = [];
    clearDockedTerminalStatusbar();
    els.terminalOutput.textContent = '(empty terminal)';
    return;
  }

  appState.terminalShowingPlaceholder = false;
  const frag = document.createDocumentFragment();
  const meta = new Array(lines.length);
  let inDiff = false;
  for (let i = 0; i < lines.length; i++) {
    const rendered = renderSingleTerminalLine(lines[i], inDiff);
    meta[i] = { inDiffIn: inDiff, inDiffOut: rendered.nextInDiff };
    inDiff = rendered.nextInDiff;
    frag.append(createTerminalLineNode(rendered));
  }
  appState.terminalLineMeta = meta;
  appState.renderedTerminalLines = lines.slice();
  els.terminalOutput.replaceChildren(frag);
  syncTerminalFooterChrome();
}

function computeLocalLinePatch(prevLines, nextLines) {
  if (prevLines.length === 0) return null;
  // Detect rolling head shift first (e.g. scrollback pushed old lines off the top)
  let dropHead = 0;
  if (prevLines.length > 0 && nextLines.length > 0 && prevLines[0] !== nextLines[0]) {
    const maxShift = Math.min(48, prevLines.length - 1);
    const needle0 = nextLines[0];
    const needle1 = nextLines[1];
    for (let s = 1; s <= maxShift; s++) {
      if (prevLines[s] === needle0 && (needle1 === undefined || prevLines[s + 1] === needle1)) {
        dropHead = s;
        break;
      }
    }
  }

  const baseLen = prevLines.length - dropHead;
  const minLen = Math.min(baseLen, nextLines.length);
  let prefix = 0;
  while (prefix < minLen && prevLines[dropHead + prefix] === nextLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < baseLen - prefix &&
    suffix < nextLines.length - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const deleteCount = baseLen - prefix - suffix;
  const insertLines = nextLines.slice(prefix, nextLines.length - suffix);
  if (dropHead === 0 && deleteCount === 0 && insertLines.length === 0) {
    return { noop: true };
  }
  if (deleteCount + insertLines.length > nextLines.length * 0.8 && dropHead === 0) {
    return null;
  }
  return { dropHead, start: prefix, deleteCount, insertLines };
}

function scheduleTerminalCommit() {
  if (appState.terminalRafId !== null) return;
  appState.terminalRafId = requestAnimationFrame(() => {
    appState.terminalRafId = null;
    const wasPinned = appState.pinnedBottom;
    const forceFull = appState.pendingTerminalFullSync;
    const isDirty = appState.pendingTerminalDirty;
    appState.pendingTerminalFullSync = false;
    appState.pendingTerminalDirty = false;

    if (forceFull) {
      rebuildAllTerminalDom();
    } else if (isDirty) {
      const nextLines = appState.terminalLines;
      const prevLines = appState.renderedTerminalLines;
      if (
        nextLines.length === 0 ||
        (nextLines.length === 1 && nextLines[0] === '') ||
        appState.terminalShowingPlaceholder ||
        prevLines.length === 0 ||
        els.terminalOutput.childNodes.length !== prevLines.length
      ) {
        rebuildAllTerminalDom();
      } else {
        const patch = computeLocalLinePatch(prevLines, nextLines);
        if (!patch) {
          rebuildAllTerminalDom();
        } else if (!patch.noop) {
          const replacedOldLines = prevLines.slice(
            patch.dropHead + patch.start,
            patch.dropHead + patch.start + patch.deleteCount
          );
          applyDomSpliceOp(patch, replacedOldLines, wasPinned);
          if (
            !appState.terminalShowingPlaceholder &&
            els.terminalOutput.childNodes.length !== nextLines.length
          ) {
            rebuildAllTerminalDom();
          } else {
            appState.renderedTerminalLines = nextLines.slice();
            syncTerminalFooterChrome();
          }
        }
      }
    }

    if (wasPinned) {
      els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
    }
  });
}

function cacheSurfacePrism(cacheKey, payload) {
  if (!cacheKey || !payload) return;
  if (surfacePrismCache.has(cacheKey)) {
    surfacePrismCache.delete(cacheKey);
  }
  surfacePrismCache.set(cacheKey, payload);
  if (surfacePrismCache.size > SURFACE_PRISM_CACHE_MAX) {
    const oldest = surfacePrismCache.keys().next().value;
    if (oldest !== undefined) surfacePrismCache.delete(oldest);
  }
}

function syncRenderModeUI() {
  const isPrism = appState.renderMode === 'prism';
  if (els.renderModeToggle) {
    for (const btn of els.renderModeToggle.querySelectorAll('.mode-seg-btn')) {
      const active = btn.dataset.mode === appState.renderMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
  if (els.prismModeSpinner) {
    els.prismModeSpinner.classList.toggle('hidden', !appState.prismBusy);
  }
  if (els.terminalOutput) {
    els.terminalOutput.classList.toggle('hidden', isPrism);
  }
  if (els.prismOutput) {
    els.prismOutput.classList.toggle('hidden', !isPrism);
  }
  if (els.terminalScroll) {
    els.terminalScroll.classList.toggle('is-prism-mode', isPrism);
  }
}

function getCurrentScreenTextForPrism() {
  if (Array.isArray(appState.terminalLines) && appState.terminalLines.length > 0) {
    return appState.terminalLines.join('\n');
  }
  return appState.screenText || '';
}

const TP_PROSE_LIST_MARKER_RE = /^\s*(?:\d{1,3}[.)]|[•●▪◦‣⁃\-*])\s+/;
const TP_PROSE_LIST_PARTS_RE = /^(\s*)(\d{1,3}[.)]|[•●▪◦‣⁃\-*])(\s+)([\s\S]*)$/;
const TP_PROSE_LIST_LEAD_RE = /^(\s*(?:\d{1,3}[.)]|[•●▪◦‣⁃\-*])\s+)([^:\n.!?]{2,40}?)(?::(?:\s|$)|\s+[—–-]\s+)/;
const TP_PROSE_BODY_LEAD_RE = /^([^:\n.!?]{2,40}?)(?::(?:\s|$)|\s+[—–-]\s+)/;
const TP_USER_PROMPT_RE = /^\s*([❯›>])(?:\s+([\s\S]*)|)$/;
const TP_SHELL_PROMPT_RE = /^\s*(?:\([^)]+\)\s+)?[A-Za-z0-9._-]+@[A-Za-z0-9._-]+(?::[^\s%$#>]+|\s+[^\s%$#>]+)?\s*[%$#]\s+\S/;
const TP_MD_CALLOUT_RE = /^\s*>\s*(?:\[![A-Z]+\]|(?:Note|Tip|Important|Warning|Caution)\s*:)/i;
const TP_STATUS_FOOTER_RE = /^(?:[>❯›]\s*)?esc\s+to\s+cancel\b/i;
const TP_INLINE_DIVIDER_RE = /^[─━═┄┅┈┉]{3,}\s+(.+?)(?:\s+[─━═┄┅┈┉]{3,})?$/;
const TP_INLINE_THOUGHT_RE = /^[○●▸▾]\s*Thought for\s+\d/i;
const TP_THOUGHT_HEAD_RE = /^[○●▸▾]?\s*Thought(?:\s+for\s+((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s|\d+[hms]))?(?:\s*([\s\S]*))?$/i;
const TP_LIVE_SPINNER_RE = /^[\u2800-\u28ff]\s+([\s\S]+)$/;
const TP_TIP_LINE_RE = /^[└╰]\s*Tip:\s*/i;
const TP_CTRL_HINT_RE = /\s*\(ctrl\+[a-z0-9]\s+to\s+[^)]+\)\s*$/i;
const TP_LIVE_VERB_RE = /^(?:Running|Searching|Reading|Viewing|Editing|Writing)\b/i;
const TP_STEP_HEADER_RE = /^(?:[\u2800-\u28ff◐◑◒◓•●○]\s+)?\d+\s*\/\s*\d+\s+steps?\b/i;
const TP_CHECKLIST_ITEM_RE = /^(?:(?:[└├│╰╭][─━]?\s*)+)?(✓|✔|☑|✅|●|◉|◐|◑|⏳|🔄|○|◎|☐|□|✗|✘|✕|❌|\[[ xX~-]\])\s+([\s\S]+)$/;
const TP_COLLAPSED_ACTIONS_RE = /^(?:…|\.{2,3})\s*\d+\s+more\s+(?:actions?|steps?|items?|lines?|files?|tools?|edits?|matches?|results?)\b/i;
const TP_TOOL_LEAD_BULLET_RE = /^\s*[•●▪◦‣⁃⏺◆◇⚡▶]\s+/;
const TP_TOOL_VERB_RE = /^((?:Explored|Read|Reading|Searched|Searching|Listed|Viewed|Viewing|Inspected|Checked|Grep|Glob|Find|Found|Ran|Running|Executed|Command|Shell|Bash|Tested|Edited|Editing|Wrote|Writing|Created|Updated|Patched|Added|Saved|Deleted|Removed|Failed)\b(?:\s+\d+\s+[a-zA-Z]+)?)/i;
const TP_AGENT_TOOL_BULLET_RE = /^\s*[●⏺⚡]\s+((?:Explored|Read|Reading|Searched|Searching|Listed|Viewed|Viewing|Inspected|Checked|Grep|Glob|Find|Found|Ran|Running|Executed|Command|Shell|Bash|Tested|Edited|Editing|Wrote|Writing|Created|Updated|Patched|Added|Saved|Deleted|Removed|Failed)\b([\s\S]*))$/i;
const TP_TOOL_COUNT_TAIL_RE = /^\s+\d+\s+(?:files?|commands?|cmds?|matches?|results?|lines?|tools?|dirs?|directories|items?|targets?|edits?|checks?|tests?)\b/i;
const TP_REAL_PATH_EXT_RE = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|mdx|txt|css|scss|less|html?|svg|png|jpe?g|webp|gif|pdf|py|rb|rs|go|java|kt|swift|c|cc|cpp|h|hpp|sh|bash|zsh|sql|env|lock|log|xml|ini|cfg|conf|proto|graphql|wasm|onnx|bin|csv|tsv|stl|3mf|step|obj|glb|usdz)(?::\d+(?::\d+)?)?$/i;
const TP_ANSI_TONES = new Set(['red', 'green', 'yellow', 'blue', 'magenta', 'cyan']);

function isExplicitAgentToolLine(trimmed, currentRole) {
  if (!trimmed || TP_INLINE_THOUGHT_RE.test(trimmed)) return false;
  const m = TP_AGENT_TOOL_BULLET_RE.exec(trimmed);
  if (!m) return false;
  if (currentRole === 'thought') return true;
  const tail = m[2] || '';
  if (TP_TOOL_COUNT_TAIL_RE.test(tail)) return true;
  if (/^\s*\(/.test(tail)) return true;
  if (TP_CTRL_HINT_RE.test(trimmed)) return true;
  return false;
}

function isLikelyFilePathSpan(seg) {
  const s = (seg || '').trim();
  if (!s || s.length < 3 || /\s/.test(s)) return false;
  if (/^(?:~\/|\.{1,2}\/|\/[A-Za-z0-9._-])/.test(s)) return true;
  if (TP_REAL_PATH_EXT_RE.test(s)) return true;
  const slashes = (s.match(/\//g) || []).length;
  if (slashes >= 2) return true;
  // Single slash without file extension (e.g. `touch/mobile`, `and/or`, `anti-float/mold-free`):
  // treat as path only if the first segment is a common repo root directory.
  if (slashes === 1) {
    return /^(?:src|lib|app|apps|packages|pkg|docs|doc|tests?|spec|scripts|public|static|assets|config|components|pages|api|server|client|cmd|internal|vendor|bin|dist|build|tmp|etc|usr|var|opt|home|Users)\//i.test(s);
  }
  return false;
}

function renderSplitPathHtml(seg, extra) {
  const idx = seg.lastIndexOf('/');
  if (idx > 0 && idx < seg.length - 1) {
    const dir = seg.slice(0, idx + 1);
    const file = seg.slice(idx + 1);
    return `<code class="tp-span tp-span-path${extra}"><span class="tp-path-dir">${escapeHtml(dir)}</span><span class="tp-path-file">${escapeHtml(file)}</span></code>`;
  }
  return `<code class="tp-span tp-span-path${extra}"><span class="tp-path-file">${escapeHtml(seg)}</span></code>`;
}

function parsePrismThoughtParts(rawText) {
  const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
  const m = TP_THOUGHT_HEAD_RE.exec(trimmed);
  if (!m) return null;
  const duration = m[1] ? m[1].replace(/\s+/g, ' ').trim() : '';
  let body = (m[2] || '').trim();
  if (body.startsWith('(') && body.endsWith(')') && body.length > 2) {
    body = body.slice(1, -1).trim();
  }
  return { duration, body };
}

function classifyPrismToolTone(cleanText, ansiStyles, toolCall) {
  const firstTone = Array.isArray(ansiStyles)
    ? ansiStyles.find((st) => st && st.start <= 2 && st.tone && TP_ANSI_TONES.has(st.tone))?.tone
    : null;
  if (firstTone === 'yellow') return 'warn';
  if (firstTone === 'green') return 'good';
  if (firstTone === 'red') return 'err';
  if (firstTone === 'blue' || firstTone === 'cyan') return 'accent';
  if (toolCall && typeof toolCall.kind === 'string') {
    if (toolCall.kind === 'run') return 'warn';
    if (toolCall.kind === 'edit') return 'good';
    if (toolCall.kind === 'read' || toolCall.kind === 'search') return 'accent';
  }
  if (/^(?:Ran|Running|Executed|Command|Shell|Bash|Tested)\b/i.test(cleanText)) return 'warn';
  if (/^(?:Edited|Editing|Wrote|Writing|Created|Updated|Patched|Added|Saved)\b/i.test(cleanText)) return 'good';
  if (/^(?:Failed|Error|Deleted|Removed)\b/i.test(cleanText)) return 'err';
  return 'accent';
}

function resolvePrismEffectiveRoles(visible) {
  const roles = visible.map((b) => b?.role || 'prose');
  for (let i = 0; i < visible.length; i++) {
    const b = visible[i];
    const r = roles[i];
    if (!b) continue;
    const text = typeof b.text === 'string' ? b.text : '';
    const trimmed = text.trim();

    if (r === 'banner' || b.preformatted) {
      roles[i] = 'banner';
      continue;
    }
    if (r === 'user_turn' || r === 'prompt') {
      if (b.promptKind === 'shell' || (r === 'prompt' && TP_SHELL_PROMPT_RE.test(text))) {
        roles[i] = 'shell_prompt';
      } else if (b.promptKind !== 'agent' && TP_STATUS_FOOTER_RE.test(trimmed)) {
        roles[i] = 'status_footer';
      } else {
        roles[i] = 'user_turn';
      }
      continue;
    }
    if (r === 'hud') {
      if (TP_STEP_HEADER_RE.test(trimmed)) {
        roles[i] = 'step_header';
      } else if (
        /^(?:[•●○▪▫◦‣⁃\-*]|\d+[.)])\s+\S/.test(trimmed) &&
        !TP_STATUS_FOOTER_RE.test(trimmed)
      ) {
        // Guard against mid-list bullets containing "·" misclassified as @hud
        roles[i] = 'list_item';
      } else if (
        i < visible.length - 5 &&
        TP_USER_PROMPT_RE.test(text) &&
        !TP_STATUS_FOOTER_RE.test(trimmed) &&
        trimmed.replace(/^\s*[❯›>]\s*/, '').trim().length > 0
      ) {
        roles[i] = 'user_turn';
      } else {
        roles[i] = 'status_footer';
      }
      continue;
    }
    if (r === 'divider') {
      roles[i] = 'inline_divider';
      continue;
    }
    if (r === 'checklist_item' || r === 'list_item' || r === 'tool_call') {
      continue;
    }
    if (TP_STATUS_FOOTER_RE.test(trimmed)) {
      roles[i] = 'status_footer';
      continue;
    }
    if (
      (r === 'thought' || r === 'prose' || r === 'log_entry') &&
      isExplicitAgentToolLine(trimmed, r)
    ) {
      roles[i] = 'tool_call';
      continue;
    }
    if (r === 'prose' && TP_INLINE_DIVIDER_RE.test(trimmed)) {
      roles[i] = 'inline_divider';
      continue;
    }
    if (r === 'prose' && TP_INLINE_THOUGHT_RE.test(trimmed)) {
      roles[i] = 'thought_inline';
      continue;
    }
    if (r === 'prose' && TP_STEP_HEADER_RE.test(trimmed)) {
      roles[i] = 'step_header';
      continue;
    }
    if ((r === 'prose' || r === 'log_entry') && TP_LIVE_SPINNER_RE.test(trimmed) && !TP_STEP_HEADER_RE.test(trimmed)) {
      roles[i] = 'live_status';
      continue;
    }
    if (
      r === 'prose' &&
      TP_CHECKLIST_ITEM_RE.test(trimmed) &&
      i > 0 &&
      (roles[i - 1] === 'step_header' || roles[i - 1] === 'checklist_item')
    ) {
      roles[i] = 'checklist_item';
      continue;
    }
    if (r !== 'prose' && r !== 'code_diff') continue;
    if (b.indent && b.indent > 0) continue;
    const pm = TP_USER_PROMPT_RE.exec(text);
    if (!pm) continue;
    if (TP_MD_CALLOUT_RE.test(text)) continue;

    const caret = pm[1];
    const body = (pm[2] || '').trim();
    const lines = trimmed.split('\n');
    const isLast = i === visible.length - 1;
    const next1 = visible[i + 1];
    const next2 = visible[i + 2];
    const nextIsAgentWork =
      (next1 &&
        (next1.role === 'thought' ||
          next1.role === 'tool_call' ||
          next1.role === 'divider' ||
          TP_INLINE_THOUGHT_RE.test((next1.text || '').trim()) ||
          TP_INLINE_DIVIDER_RE.test((next1.text || '').trim()))) ||
      (next2 &&
        (next2.role === 'thought' ||
          next2.role === 'tool_call' ||
          TP_INLINE_THOUGHT_RE.test((next2.text || '').trim())));
    const hasNeutralBg = Boolean(b.hasBg && b.bgKind !== 'chromatic');

    if (r === 'code_diff') {
      // Only rescue short 1-2 line misclassified prompts (e.g. `> f`), never diffs or multi-line code blocks
      if (lines.length > 2) continue;
      if (/^(?:@@|\+\+\+|---)/.test(trimmed) || /[;{}]$/.test(body)) continue;
      if (hasNeutralBg || isLast || caret !== '>' || nextIsAgentWork) {
        roles[i] = 'user_turn';
      }
      continue;
    }

    // r === 'prose': promote on strong neutral ANSI background signal, unambiguous caret, turn boundary, or trailing composer
    if (hasNeutralBg || caret !== '>' || nextIsAgentWork || isLast) {
      roles[i] = 'user_turn';
    }
  }
  return roles;
}

function classifyPrismWorkBucket(cleanText, ansiStyles, toolCall) {
  if (TP_LIVE_VERB_RE.test(cleanText)) return 'live';
  if (toolCall && typeof toolCall.kind === 'string') {
    if (toolCall.kind === 'run') return 'run';
    if (toolCall.kind === 'edit') return 'edit';
    if (toolCall.kind === 'read' || toolCall.kind === 'search') return 'read';
  }
  if (/^(?:Failed|Error|Deleted|Removed)\b/i.test(cleanText)) return 'err';
  if (/^(?:Ran|Running|Executed|Command|Shell|Bash|Tested)\b/i.test(cleanText)) return 'run';
  if (/^(?:Edited|Editing|Wrote|Writing|Created|Updated|Patched|Added|Saved)\b/i.test(cleanText)) return 'edit';
  if (/^(?:Explored|Read|Reading|Searched|Searching|Listed|Viewed|Viewing|Inspected|Checked|Grep|Glob|Find|Found)\b/i.test(cleanText)) {
    return 'read';
  }
  const tone = classifyPrismToolTone(cleanText, ansiStyles, toolCall);
  if (tone === 'warn') return 'run';
  if (tone === 'good') return 'edit';
  if (tone === 'err') return 'err';
  return 'read';
}

function extractPrismArtifactHints(payload, bucket, out, seen) {
  if (!payload || out.length >= 2) return;
  const text = payload.trim();
  if (!text) return;

  // Split multi-item payloads joined by middot or comma (e.g. `prism-calm-mocks.html, styles.css` or `node --check public/app.js · npm test ×2`)
  const parts = text.split(/\s*[·,]\s*/).filter(Boolean);
  for (const part of parts) {
    if (out.length >= 2) break;
    const cleaned = part
      .replace(/\s*[×x]\d+\s*$/i, '')
      .replace(/^["'`(]+|["'`)]+$/g, '')
      .trim();
    if (!cleaned) continue;

    // File path or filename with known extension
    const fileMatch = /([A-Za-z0-9._-]+\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|mdx|txt|css|scss|html?|svg|py|rb|rs|go|swift|sh|sql|wasm|onnx))\b/i.exec(
      cleaned,
    );
    if (fileMatch) {
      const name = fileMatch[1];
      const key = name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(name);
      }
      continue;
    }

    // Concise command token for `run` actions (e.g. `npm test`, `git status`, `ego-browser`, `grep`)
    if (bucket === 'run' || bucket === 'live') {
      const cmdPart = cleaned.split(/\s*[|;&]\s*/)[0].trim();
      const tokens = cmdPart.split(/\s+/).filter(Boolean);
      if (tokens.length > 0) {
        let bin = tokens[0].replace(/^.*\//, '');
        if (/^[A-Za-z0-9._-]+$/.test(bin)) {
          let label = bin;
          if (
            tokens.length > 1 &&
            /^(?:npm|pnpm|yarn|bun|git|cargo|go|node|npx|python3?|pytest|swift|xcodebuild|make|docker|kubectl)$/i.test(bin) &&
            /^[A-Za-z0-9._:-]+$/.test(tokens[1]) &&
            !tokens[1].startsWith('-')
          ) {
            label = `${bin} ${tokens[1]}`;
          }
          if (label.length > 22) label = `${label.slice(0, 21)}…`;
          const key = label.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            out.push(label);
          }
        }
      }
    }
  }
}

function renderPrismToolRowHtml(block, surfaceKey) {
  const rawText = typeof block.text === 'string' ? block.text : '';
  const trimmed = rawText.trim();
  if (block.toolCall?.kind === 'summary' || TP_COLLAPSED_ACTIONS_RE.test(trimmed)) {
    return `<div class="tp-tool-summary-row">${escapeHtml(trimmed)}</div>`;
  }
  const leadMatch = TP_TOOL_LEAD_BULLET_RE.exec(rawText);
  const shift = leadMatch ? Array.from(leadMatch[0]).length : 0;
  let cleanText = leadMatch ? rawText.slice(leadMatch[0].length) : rawText;
  cleanText = cleanText.replace(TP_CTRL_HINT_RE, '').trimEnd();
  const cleanTotal = Array.from(cleanText).length;
  const shiftedSpans = shift > 0 ? slicePrismRuns(block.spans, shift, shift + cleanTotal) : slicePrismRuns(block.spans, 0, cleanTotal);
  const shiftedAnsi = shift > 0 ? slicePrismRuns(block.ansiStyles, shift, shift + cleanTotal) : slicePrismRuns(block.ansiStyles, 0, cleanTotal);

  const bucket = classifyPrismWorkBucket(cleanText, block.ansiStyles, block.toolCall);
  const dotCls = `is-${bucket}`;

  let verbHtml = '';
  let cmdHtml = '';
  const vm = TP_TOOL_VERB_RE.exec(cleanText);
  if (vm) {
    const verb = vm[1];
    const verbLen = Array.from(verb).length;
    let restText = cleanText.slice(verb.length);
    const leadingSpace = /^\s+/.exec(restText);
    const spaceLen = leadingSpace ? Array.from(leadingSpace[0]).length : 0;
    restText = restText.slice(leadingSpace ? leadingSpace[0].length : 0);
    let restStart = verbLen + spaceLen;
    let restEnd = cleanTotal;
    // Strip outer wrapping parens on single command payloads e.g. `Ran (ego-browser ...)`
    if (restText.startsWith('(') && restText.endsWith(')') && restText.length > 2) {
      restText = restText.slice(1, -1);
      restStart += 1;
      restEnd -= 1;
    }
    const restSpans = slicePrismRuns(shiftedSpans, restStart, restEnd);
    const restAnsi = slicePrismRuns(shiftedAnsi, restStart, restEnd);
    verbHtml = `<span class="tp-tool-verb">${escapeHtml(verb)}</span>`;
    cmdHtml = `<span class="tp-tool-cmd">${renderPrismSpansHtml(restText, restSpans, restAnsi)}</span>`;
  } else {
    cmdHtml = `<span class="tp-tool-cmd">${renderPrismSpansHtml(cleanText, shiftedSpans, shiftedAnsi)}</span>`;
  }

  const metaBits = [];
  if (block.timestamp) {
    const tsRange =
      block.lastTimestamp && block.lastTimestamp !== block.timestamp
        ? `${block.timestamp}–${block.lastTimestamp}`
        : block.timestamp;
    metaBits.push(`<span class="tp-ts">${escapeHtml(tsRange)}</span>`);
  }
  if (block.source) {
    metaBits.push(`<span class="tp-src">${escapeHtml(block.source)}</span>`);
  }
  const metaHtml = metaBits.length > 0 ? `<span class="tp-tool-meta">${metaBits.join(' · ')}</span>` : '';

  const expandKey = `${surfaceKey || ''}|${cleanText.slice(0, 72)}`;
  const expandedCls = prismToolExpandState.has(expandKey) ? ' is-expanded' : '';

  return (
    `<div class="tp-tool-row${expandedCls}" data-tool-key="${escapeHtml(expandKey)}">` +
    `<span class="tp-sdot ${dotCls}" aria-hidden="true"></span>` +
    `${verbHtml}${cmdHtml}${metaHtml}` +
    `</div>`
  );
}

function summarizePrismWorkTools(toolBlocks, extraSummaries, liveInfo) {
  const counts = { read: 0, edit: 0, run: 0, err: 0, other: 0 };
  let liveLabel = liveInfo ? (liveInfo.elapsed ? `running ${liveInfo.elapsed}` : liveInfo.body || 'running') : '';
  const artifacts = [];
  const seenArtifacts = new Set();

  for (const block of toolBlocks) {
    const rawText = typeof block?.text === 'string' ? block.text : '';
    const trimmed = rawText.trim();
    if (!trimmed || block?.toolCall?.kind === 'summary' || TP_COLLAPSED_ACTIONS_RE.test(trimmed)) {
      continue;
    }
    const leadMatch = TP_TOOL_LEAD_BULLET_RE.exec(rawText);
    const cleanText = (leadMatch ? rawText.slice(leadMatch[0].length) : rawText)
      .replace(TP_CTRL_HINT_RE, '')
      .trim();
    const bucket = classifyPrismWorkBucket(cleanText, block?.ansiStyles, block?.toolCall);
    const vm = TP_TOOL_VERB_RE.exec(cleanText);
    let count = 1;
    let payload = cleanText;
    if (vm) {
      const numMatch = /\b(\d+)\b/.exec(vm[1]);
      if (numMatch) {
        const parsed = Number.parseInt(numMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) count = parsed;
      }
      let rest = cleanText.slice(vm[1].length).trim();
      if (rest.startsWith('(') && rest.endsWith(')') && rest.length > 2) {
        rest = rest.slice(1, -1).trim();
      }
      payload = rest;
    }

    if (bucket === 'live') {
      if (!liveLabel) {
        liveLabel = (vm ? vm[1].trim() : 'running').toLowerCase();
      }
    } else if (bucket === 'read' || bucket === 'edit' || bucket === 'run' || bucket === 'err') {
      counts[bucket] += count;
    } else {
      counts.other += count;
    }

    extractPrismArtifactHints(payload, bucket, artifacts, seenArtifacts);
  }

  let unparsedMore = 0;
  for (const rawSummary of extraSummaries) {
    const text = String(rawSummary || '');
    let matchedBreakdown = false;
    const paren = /\(([^)]+)\)/.exec(text);
    if (paren) {
      const inner = paren[1];
      const readM = /(\d+)\s+(?:reads?|explored|files?|search(?:es)?|lookups?)\b/i.exec(inner);
      const editM = /(\d+)\s+(?:edits?|writes?|updates?|patches?)\b/i.exec(inner);
      const runM = /(\d+)\s+(?:commands?|cmds?|runs?|tests?|execs?)\b/i.exec(inner);
      const errM = /(\d+)\s+(?:errors?|failures?|failed)\b/i.exec(inner);
      if (readM) {
        counts.read += Number.parseInt(readM[1], 10) || 0;
        matchedBreakdown = true;
      }
      if (editM) {
        counts.edit += Number.parseInt(editM[1], 10) || 0;
        matchedBreakdown = true;
      }
      if (runM) {
        counts.run += Number.parseInt(runM[1], 10) || 0;
        matchedBreakdown = true;
      }
      if (errM) {
        counts.err += Number.parseInt(errM[1], 10) || 0;
        matchedBreakdown = true;
      }
    }
    if (!matchedBreakdown) {
      const moreM = /(\d+)\s+more\b/i.exec(text);
      if (moreM) unparsedMore += Number.parseInt(moreM[1], 10) || 0;
    }
  }

  const items = [];
  if (liveLabel) {
    items.push(
      `<span class="tp-work-item is-live-label"><span class="tp-sdot is-live" aria-hidden="true"></span>${escapeHtml(liveLabel)}</span>`,
    );
  }
  if (counts.read > 0) {
    items.push(
      `<span class="tp-work-item"><span class="tp-sdot is-read" aria-hidden="true"></span>${counts.read} read</span>`,
    );
  }
  if (counts.edit > 0) {
    items.push(
      `<span class="tp-work-item"><span class="tp-sdot is-edit" aria-hidden="true"></span>${counts.edit} edit</span>`,
    );
  }
  if (counts.run > 0) {
    items.push(
      `<span class="tp-work-item"><span class="tp-sdot is-run" aria-hidden="true"></span>${counts.run} run</span>`,
    );
  }
  if (counts.err > 0) {
    items.push(
      `<span class="tp-work-item"><span class="tp-sdot is-err" aria-hidden="true"></span>${counts.err} err</span>`,
    );
  }
  if (counts.other > 0) {
    items.push(
      `<span class="tp-work-item"><span class="tp-sdot is-read" aria-hidden="true"></span>${counts.other} action${counts.other === 1 ? '' : 's'}</span>`,
    );
  }
  if (unparsedMore > 0) {
    items.push(`<span class="tp-work-more">+${unparsedMore} more</span>`);
  }

  const dotsHtml = `<span class="tp-work-dots">${items.join('')}</span>`;
  const artifactHtml =
    artifacts.length > 0
      ? `<span class="tp-work-artifacts"> · ${escapeHtml(artifacts.join(', '))}</span>`
      : '';

  return {
    html: `${dotsHtml}${artifactHtml}`,
    isLive: Boolean(liveLabel),
  };
}

function slicePrismRuns(runs, start, end) {
  if (!Array.isArray(runs) || runs.length === 0) return [];
  const out = [];
  for (const r of runs) {
    if (!r || typeof r.start !== 'number' || typeof r.end !== 'number') continue;
    if (r.end <= start || r.start >= end) continue;
    const s = Math.max(0, r.start - start);
    const e = Math.min(end - start, r.end - start);
    if (e > s) out.push({ ...r, start: s, end: e });
  }
  return out;
}

function renderPrismSpansHtml(text, spans, ansiStyles) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw) return '';
  const validSpans = Array.isArray(spans)
    ? spans.filter((s) => s && typeof s.start === 'number' && typeof s.end === 'number' && s.end > s.start)
    : [];
  const validAnsi = Array.isArray(ansiStyles)
    ? ansiStyles.filter((s) => s && typeof s.start === 'number' && typeof s.end === 'number' && s.end > s.start)
    : [];
  if (validSpans.length === 0 && validAnsi.length === 0) {
    return escapeHtml(raw);
  }

  const chars = Array.from(raw);
  const len = chars.length;
  if (len === 0) return '';

  const cuts = new Set([0, len]);
  for (const sp of validSpans) {
    if (sp.start < len && sp.end > 0) {
      cuts.add(Math.max(0, Math.min(len, sp.start)));
      cuts.add(Math.max(0, Math.min(len, sp.end)));
    }
  }
  for (const st of validAnsi) {
    if (st.start < len && st.end > 0) {
      cuts.add(Math.max(0, Math.min(len, st.start)));
      cuts.add(Math.max(0, Math.min(len, st.end)));
    }
  }

  const pts = Array.from(cuts).sort((a, b) => a - b);
  let html = '';
  for (let i = 0; i < pts.length - 1; i++) {
    const start = pts[i];
    const end = pts[i + 1];
    if (end <= start) continue;
    const seg = chars.slice(start, end).join('');
    const esc = escapeHtml(seg);

    let sp = null;
    for (const cand of validSpans) {
      if (cand.start <= start && cand.end >= end) {
        sp = cand;
        break;
      }
    }
    let st = null;
    for (const cand of validAnsi) {
      if (cand.start <= start && cand.end >= end) {
        st = cand;
        break;
      }
    }

    const ansiCls = [];
    if (st) {
      if (st.tone && TP_ANSI_TONES.has(st.tone)) ansiCls.push(`tp-ansi-${st.tone}`);
      if (st.bold) ansiCls.push('tp-ansi-bold');
      if (st.dim) ansiCls.push('tp-ansi-dim');
    }
    const extra = ansiCls.length > 0 ? ` ${ansiCls.join(' ')}` : '';

    if (!sp) {
      if (ansiCls.length === 0) {
        html += esc;
      } else if (st.bold && !st.dim && !st.tone) {
        html += `<strong class="tp-ansi-bold">${esc}</strong>`;
      } else {
        html += `<span class="${ansiCls.join(' ')}">${esc}</span>`;
      }
      continue;
    }

    switch (sp.type) {
      case 'url':
        if (/^https?:\/\//i.test(seg)) {
          html += `<a class="tp-span tp-span-url${extra}" href="${escapeHtml(seg)}" target="_blank" rel="noopener noreferrer">${esc}</a>`;
        } else {
          html += `<span class="tp-span tp-span-url${extra}">${esc}</span>`;
        }
        break;
      case 'path':
        if (isLikelyFilePathSpan(seg)) {
          html += renderSplitPathHtml(seg, extra);
        } else {
          html += extra ? `<span class="${ansiCls.join(' ')}">${esc}</span>` : esc;
        }
        break;
      case 'id':
        html += `<code class="tp-span tp-span-id${extra}">${esc}</code>`;
        break;
      case 'cmd':
        html += `<code class="tp-span tp-span-cmd${extra}">${esc}</code>`;
        break;
      case 'flag':
        html += `<code class="tp-span tp-span-flag${extra}">${esc}</code>`;
        break;
      case 'metric':
        html += `<span class="tp-span tp-span-metric${extra}">${esc}</span>`;
        break;
      case 'status_ok':
        html += `<span class="tp-span tp-span-ok${extra}">${esc}</span>`;
        break;
      case 'status_err':
        html += `<span class="tp-span tp-span-err${extra}">${esc}</span>`;
        break;
      case 'mention':
        html += `<span class="tp-span tp-span-mention${extra}">${esc}</span>`;
        break;
      default:
        html += extra ? `<span class="${ansiCls.join(' ')}">${esc}</span>` : esc;
        break;
    }
  }
  return html;
}

function renderPrismProseHtml(text, spans, ansiStyles, options = {}) {
  const raw = typeof text === 'string' ? text : '';
  const baseSpans = Array.isArray(spans) ? spans : [];
  const baseAnsi = Array.isArray(ansiStyles) ? ansiStyles : [];
  const hasBoldAlready = baseAnsi.some((st) => st && st.bold);

  // 1. Unwrap inline Markdown **bold** markers in prose and promote to bold runs
  if (!hasBoldAlready && raw.includes('**')) {
    const mdBoldRe = /\*\*([^*\n]{2,80}?)\*\*/g;
    const matches = [];
    let m;
    while ((m = mdBoldRe.exec(raw)) !== null) {
      matches.push({ rawStart: m.index, rawEnd: m.index + m[0].length });
    }
    if (matches.length > 0) {
      const origCps = Array.from(raw);
      const removed = new Uint8Array(origCps.length);
      const boldRangesRaw = [];
      for (const mt of matches) {
        const cpStart = Array.from(raw.slice(0, mt.rawStart)).length;
        const cpEnd = Array.from(raw.slice(0, mt.rawEnd)).length;
        removed[cpStart] = 1;
        removed[cpStart + 1] = 1;
        removed[cpEnd - 2] = 1;
        removed[cpEnd - 1] = 1;
        boldRangesRaw.push([cpStart + 2, cpEnd - 2]);
      }
      const oldToNew = new Int32Array(origCps.length + 1);
      const cleanCps = [];
      for (let i = 0; i < origCps.length; i++) {
        oldToNew[i] = cleanCps.length;
        if (!removed[i]) cleanCps.push(origCps[i]);
      }
      oldToNew[origCps.length] = cleanCps.length;
      const remap = (runs) =>
        runs
          .map((r) => ({
            ...r,
            start: oldToNew[Math.min(Math.max(0, r.start), origCps.length)],
            end: oldToNew[Math.min(Math.max(0, r.end), origCps.length)],
          }))
          .filter((r) => r.end > r.start);
      const nextAnsi = remap(baseAnsi);
      for (const [rs, re] of boldRangesRaw) {
        const ns = oldToNew[rs];
        const ne = oldToNew[re];
        if (ne > ns) nextAnsi.push({ start: ns, end: ne, bold: true });
      }
      return renderPrismSpansHtml(cleanCps.join(''), remap(baseSpans), nextAnsi);
    }
  }

  return renderPrismSpansHtml(raw, baseSpans, baseAnsi);
}

function computePrismIndentLevels(visible, effectiveRoles) {
  const levels = new Array(visible.length).fill(0);
  let i = 0;
  while (i < visible.length) {
    const role = (effectiveRoles ? effectiveRoles[i] : visible[i]?.role) || 'prose';
    if (role !== 'prose' && role !== 'list_item') {
      i++;
      continue;
    }
    const runIndices = [];
    let j = i;
    while (j < visible.length) {
      const r = (effectiveRoles ? effectiveRoles[j] : visible[j]?.role) || 'prose';
      if (
        r === 'user_turn' ||
        r === 'prompt' ||
        r === 'shell_prompt' ||
        r === 'banner' ||
        r === 'thought' ||
        r === 'thought_inline' ||
        r === 'tool_call' ||
        r === 'status_footer' ||
        r === 'inline_divider'
      ) {
        break;
      }
      if (r === 'prose' || r === 'list_item') runIndices.push(j);
      j++;
    }
    if (runIndices.length > 0) {
      const indents = runIndices.map((idx) => {
        const v = visible[idx]?.indent;
        return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
      });
      const unique = Array.from(new Set(indents)).sort((a, b) => a - b);
      if (unique.length > 1) {
        const base = unique[0];
        let minGap = Infinity;
        for (let k = 1; k < unique.length; k++) {
          const gap = unique[k] - unique[k - 1];
          if (gap >= 2 && gap < minGap) minGap = gap;
        }
        const step = Number.isFinite(minGap) ? Math.max(2, Math.min(4, minGap)) : 2;
        for (let k = 0; k < runIndices.length; k++) {
          const delta = Math.max(0, indents[k] - base);
          levels[runIndices[k]] = delta >= 2 ? Math.min(3, Math.max(1, Math.round(delta / step))) : 0;
        }
      }
    }
    i = j;
  }
  return levels;
}

function isPrismSectionHeading(visible, index, isListItem) {
  if (isListItem) return false;
  const b = visible[index];
  if (!b || (b.role || 'prose') !== 'prose') return false;
  const trimmed = (b.text || '').trim();
  if (trimmed.length < 3 || trimmed.length > 76 || trimmed.includes('\n')) return false;
  if (!/^[A-Z0-9#\u4e00-\u9fff]/.test(trimmed)) return false;
  if (/[.!?;,:]$/.test(trimmed)) return false;
  if (/^(?:https?:\/\/|\/)/.test(trimmed)) return false;
  const next = visible[index + 1];
  if (!next) return false;
  const nextRole = next.role || 'prose';
  if (nextRole === 'table' || nextRole === 'code_diff' || nextRole === 'list_item' || nextRole === 'checklist_item') {
    return true;
  }
  if (nextRole === 'prose') {
    const nextText = (next.text || '').trim();
    if (TP_PROSE_LIST_MARKER_RE.test(nextText)) return true;
    if ((next.indent || 0) > (b.indent || 0)) return true;
  }
  return false;
}

function buildPrismMetaRowHtml(block, tagLabel, tagClass) {
  const parts = [];
  if (tagLabel) {
    parts.push(`<span class="tp-tag ${tagClass || ''}">${escapeHtml(tagLabel)}</span>`);
  }
  if (block.timestamp) {
    const tsRange =
      block.lastTimestamp && block.lastTimestamp !== block.timestamp
        ? `${block.timestamp}–${block.lastTimestamp}`
        : block.timestamp;
    parts.push(`<span class="tp-ts">${escapeHtml(tsRange)}</span>`);
  }
  if (block.source) {
    parts.push(`<span class="tp-src">${escapeHtml(block.source)}</span>`);
  }
  if (parts.length === 0) return '';
  return `<div class="tp-meta-row">${parts.join('')}</div>`;
}

function getPrismBlockDetailKey(surfaceKey, block, index) {
  const head = (block.text || '').slice(0, 64);
  return `${surfaceKey || ''}|${block.role}|${index}|${head}`;
}

function isPrismDuplicateDockedFooter(block, isNearEnd, hasOtherContent = false) {
  if (!isNearEnd) return false;
  const text = (block.text || '').trim();
  if (!text) return true;
  if ((block.role === 'prompt' || block.role === 'hud') && /^[❯›>$]\s*$/.test(text)) {
    return Boolean(appState.lastDockedStatusHtml) || hasOtherContent;
  }
  if (!appState.lastDockedStatusHtml) return false;
  if (TERM_STATUSBAR_RE.test(text) && TERM_STATUSBAR_KEYWORD_RE.test(text)) return true;
  return false;
}

function formatTermPrismModelLabel(model) {
  if (!model || model === 'v6-tiny') return 'TermPrism v6.1-tiny';
  return `TermPrism ${model}`;
}

function renderPrismLoading(message) {
  if (!els.prismOutput) return;
  appState.prismShowingPlaceholder = true;
  els.prismOutput.innerHTML = `<div class="tp-state-card" role="status" aria-live="polite"><div class="tp-state-head"><span class="inline-spinner" aria-hidden="true"></span><span>${escapeHtml(message || `Structuring terminal with ${formatTermPrismModelLabel(appState.termprismStatus?.model)}…`)}</span></div><span class="muted">Running local ONNX inference on your Mac bridge.</span></div>`;
}

function renderPrismError(message) {
  if (!els.prismOutput) return;
  appState.prismShowingPlaceholder = true;
  const card = document.createElement('div');
  card.className = 'tp-state-card';
  card.innerHTML = `<div class="tp-state-head"><span>TermPrism unavailable</span></div><span>${escapeHtml(message || 'Could not parse terminal output.')}</span>`;
  const actions = document.createElement('div');
  actions.className = 'tp-state-actions';
  const fallbackBtn = document.createElement('button');
  fallbackBtn.type = 'button';
  fallbackBtn.className = 'tp-mini-btn';
  fallbackBtn.textContent = 'Switch to Classic';
  fallbackBtn.addEventListener('click', () => {
    void setRenderMode('classic');
  });
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'tp-mini-btn';
  retryBtn.textContent = 'Retry Prism';
  retryBtn.addEventListener('click', () => {
    void requestPrismParseForCurrentSurface({ forceSetup: true });
  });
  actions.append(retryBtn, fallbackBtn);
  card.appendChild(actions);
  els.prismOutput.replaceChildren(card);
}

function renderPrismBlocks(blocks, stats, surfaceKey) {
  if (!els.prismOutput) return;
  const wasPinned = appState.pinnedBottom;
  appState.prismShowingPlaceholder = false;

  const list = Array.isArray(blocks) ? blocks : [];
  const hasNonEmptyContent = list.some(
    (b) =>
      b &&
      b.role !== 'blank' &&
      b.role !== 'chrome' &&
      !((b.role === 'prompt' || b.role === 'hud') && /^\s*[❯›>$]?\s*$/.test(b.text || ''))
  );
  const visible = [];
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (!b || b.role === 'blank' || b.role === 'chrome') continue;
    if (isPrismDuplicateDockedFooter(b, i >= list.length - 4, hasNonEmptyContent)) continue;
    visible.push(b);
  }

  if (visible.length === 0) {
    // On a fresh 1-line terminal (e.g. newly launched agy), never hide real content behind a
    // generic placeholder just because the lone line classified as chrome or a docked footer.
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (!b || b.role === 'blank') continue;
      const trimmed = typeof b.text === 'string' ? b.text.trim() : '';
      if (!trimmed || /^[─━═┄┈\-_=·•\s]+$/.test(trimmed)) continue;
      visible.push(b);
    }
    if (visible.length === 0) {
      const rawFallback = typeof appState.screenText === 'string' ? appState.screenText.trim() : '';
      if (rawFallback) {
        visible.push({ role: 'prose', text: rawFallback });
      } else {
        els.prismOutput.innerHTML = `<div class="tp-state-card"><span class="muted">Waiting for terminal output…</span></div>`;
        return;
      }
    }
  }

  const effectiveRoles = resolvePrismEffectiveRoles(visible);
  const indentLevels = computePrismIndentLevels(visible, effectiveRoles);
  const frag = document.createDocumentFragment();
  let checklistTreeOffset = 0;
  for (let i = 0; i < visible.length; i++) {
    const b = visible[i];
    const role = effectiveRoles[i] || 'prose';
    const text = typeof b.text === 'string' ? b.text : '';
    const detailKey = getPrismBlockDetailKey(surfaceKey, b, i);
    if (role !== 'checklist_item') {
      checklistTreeOffset = 0;
    }

    if (role === 'banner') {
      const pre = document.createElement('pre');
      pre.className = 'tp-block tp-banner';
      pre.innerHTML = renderPrismSpansHtml(text, b.spans, b.ansiStyles);
      frag.appendChild(pre);
      continue;
    }

    if (role === 'shell_prompt') {
      const el = document.createElement('div');
      el.className = 'tp-block tp-shell-prompt';
      el.innerHTML = renderPrismSpansHtml(text, b.spans, b.ansiStyles);
      frag.appendChild(el);
      continue;
    }

    if (role === 'user_turn' || role === 'prompt') {
      const prefixMatch = /^\s*([❯›>$])\s*/.exec(text);
      const caret = prefixMatch ? prefixMatch[1] : '>';
      const cleaned = prefixMatch ? text.slice(prefixMatch[0].length) : text;
      const shift = prefixMatch ? Array.from(prefixMatch[0]).length : 0;
      const totalLen = Array.from(text).length;
      const shiftedSpans = shift > 0 ? slicePrismRuns(b.spans, shift, totalLen) : b.spans;
      const shiftedAnsi = shift > 0 ? slicePrismRuns(b.ansiStyles, shift, totalLen) : b.ansiStyles;
      const isEmptyPrompt = cleaned.trim().length === 0;
      const el = document.createElement('div');
      if (isEmptyPrompt) {
        el.className = 'tp-block tp-prompt tp-prompt-empty';
        el.innerHTML = `<span class="tp-prompt-caret" aria-hidden="true">${escapeHtml(caret)}</span>`;
      } else {
        el.className = 'tp-block tp-prompt';
        const bodyHtml = renderPrismSpansHtml(cleaned, shiftedSpans, shiftedAnsi);
        const tsHtml = b.timestamp ? `<span class="tp-prompt-ts">${escapeHtml(b.timestamp)}</span>` : '';
        el.innerHTML =
          `<div class="tp-prompt-line"><span class="tp-prompt-caret" aria-hidden="true">${escapeHtml(caret)}</span><span class="tp-prompt-body">${bodyHtml}</span>${tsHtml}</div>`;
      }
      frag.appendChild(el);
      continue;
    }

    if (role === 'inline_divider') {
      const m = TP_INLINE_DIVIDER_RE.exec(text.trim());
      const label = b.divider?.label || (m ? m[1].trim() : text.trim());
      const el = document.createElement('div');
      el.className = 'tp-block tp-inline-divider';
      el.innerHTML = `<span>${escapeHtml(label)}</span>`;
      frag.appendChild(el);
      continue;
    }

    if (role === 'status_footer') {
      const cleaned = text.trim().replace(/^[>❯›]\s*/, '');
      const parts = cleaned.split(/\s{3,}/).filter(Boolean);
      const el = document.createElement('div');
      el.className = 'tp-block tp-status-footer';
      el.innerHTML =
        parts.length >= 2
          ? `<span class="tp-status-footer-left">${escapeHtml(parts[0])}</span><span class="tp-status-footer-right">${escapeHtml(parts.slice(1).join(' · '))}</span>`
          : `<span>${escapeHtml(cleaned)}</span>`;
      frag.appendChild(el);
      continue;
    }

    if (role === 'step_header') {
      const el = document.createElement('div');
      el.className = 'tp-block tp-step-header';
      el.innerHTML = renderPrismSpansHtml(text, b.spans, b.ansiStyles);
      frag.appendChild(el);
      continue;
    }

    if (role === 'checklist_item') {
      const cm = TP_CHECKLIST_ITEM_RE.exec(text.trim());
      const el = document.createElement('div');
      el.className = 'tp-block tp-checklist-item';
      const rawCheckLevel =
        typeof b.checklistItem?.level === 'number' && b.checklistItem.level > 0
          ? b.checklistItem.level
          : 0;
      if (b.checklistItem?.treePrefix && rawCheckLevel === 0) {
        checklistTreeOffset = 1;
      }
      const checkLevel = Math.min(3, Math.max(0, rawCheckLevel - (b.checklistItem?.treePrefix ? 0 : checklistTreeOffset)));
      if (checkLevel > 0) {
        el.style.setProperty('--tp-check-level', String(checkLevel));
      }
      if (cm) {
        const icon = b.checklistItem?.marker || cm[1];
        const body = cm[2];
        const state = b.checklistItem?.state;
        const iconCls =
          state === 'done'
            ? 'is-done'
            : state === 'active'
              ? 'is-active'
              : state === 'failed'
                ? 'is-err'
                : state === 'pending'
                  ? 'is-pending'
                  : icon === '✓' || icon === '✔' || icon === '☑' || icon === '✅'
                    ? 'is-done'
                    : icon === '●' || icon === '◉'
                      ? 'is-active'
                      : icon === '✗' || icon === '✘' || icon === '✕' || icon === '❌'
                        ? 'is-err'
                        : 'is-pending';
        const prefixLen = Array.from(text.slice(0, text.length - body.length)).length;
        const totalLen = Array.from(text).length;
        const bodySpans = slicePrismRuns(b.spans, prefixLen, totalLen);
        const bodyAnsi = slicePrismRuns(b.ansiStyles, prefixLen, totalLen);
        el.innerHTML = `<span class="tp-check-icon ${iconCls}" aria-hidden="true">${escapeHtml(icon)}</span><span class="tp-check-body ${iconCls}">${renderPrismSpansHtml(body, bodySpans, bodyAnsi)}</span>`;
      } else {
        el.innerHTML = renderPrismSpansHtml(text, b.spans, b.ansiStyles);
      }
      frag.appendChild(el);
      continue;
    }

    if (role === 'live_status') {
      const lm = TP_LIVE_SPINNER_RE.exec(text.trim());
      let body = lm ? lm[1].trim() : text.trim();
      let elapsed = '';
      const tm = /\s+(\d+(?:\.\d+)?[hms](?:\s*\d+s)?)$/.exec(body);
      if (tm) {
        elapsed = tm[1];
        body = body.slice(0, tm.index).trim();
      }
      const el = document.createElement('div');
      el.className = 'tp-block tp-live-band';
      el.innerHTML =
        `<div class="tp-live-left"><span class="tp-inline-dot tp-inline-dot-live" aria-hidden="true"></span><span class="tp-live-text">${escapeHtml(body)}</span></div>` +
        (elapsed ? `<span class="tp-live-time">${escapeHtml(elapsed)}</span>` : '');
      frag.appendChild(el);
      continue;
    }

    if (role === 'thought_inline' || role === 'thought' || role === 'tool_call') {
      // W1 · Single Tinted Sheet: unify a thought + its contiguous tool calls (+ collapsed rollups + trailing live status) into ONE cohesive block
      let thoughtBlock = null;
      let j = i;
      if (role === 'thought_inline' || role === 'thought') {
        thoughtBlock = b;
        j = i + 1;
      }

      const groupBlocks = [];
      const extraSummaries = [];
      const groupRows = [];
      let liveInfo = null;

      while (j < visible.length) {
        const nextBlock = visible[j];
        const nextRole = effectiveRoles[j] || 'prose';
        const nextText = typeof nextBlock?.text === 'string' ? nextBlock.text.trim() : '';
        if (nextRole === 'tool_call') {
          if (nextBlock?.toolCall?.kind === 'summary' || TP_COLLAPSED_ACTIONS_RE.test(nextText)) {
            extraSummaries.push(nextText);
            groupRows.push(`<div class="tp-tool-summary-row">${escapeHtml(nextText)}</div>`);
          } else {
            groupBlocks.push(nextBlock);
            groupRows.push(renderPrismToolRowHtml(nextBlock, surfaceKey));
          }
          j++;
          continue;
        }
        if (
          (nextRole === 'prose' || nextRole === 'log_entry') &&
          TP_COLLAPSED_ACTIONS_RE.test(nextText)
        ) {
          extraSummaries.push(nextText);
          groupRows.push(`<div class="tp-tool-summary-row">${escapeHtml(nextText)}</div>`);
          j++;
          continue;
        }
        if (nextRole === 'live_status' && (thoughtBlock || groupBlocks.length > 0)) {
          const lm = TP_LIVE_SPINNER_RE.exec(nextText);
          let bodyTxt = lm ? lm[1].trim() : nextText;
          let elapsed = '';
          const tm = /\s+(\d+(?:\.\d+)?[hms](?:\s*\d+s)?)$/.exec(bodyTxt);
          if (tm) {
            elapsed = tm[1];
            bodyTxt = bodyTxt.slice(0, tm.index).trim();
          }
          liveInfo = { body: bodyTxt, elapsed };
          groupRows.push(
            `<div class="tp-tool-row">` +
              `<span class="tp-sdot is-live" aria-hidden="true"></span>` +
              `<span class="tp-tool-verb">running</span>` +
              `<span class="tp-tool-cmd">${escapeHtml(bodyTxt)}${elapsed ? ` (${escapeHtml(elapsed)})` : ''}</span>` +
              `</div>`,
          );
          j++;
          continue;
        }
        break;
      }

      let thoughtTime = '';
      let thoughtLead = '';
      let thoughtExtraHtml = '';
      if (thoughtBlock) {
        const tText = typeof thoughtBlock.text === 'string' ? thoughtBlock.text : '';
        const tLines = tText.split('\n').filter((ln, idx, arr) => idx < arr.length - 1 || ln.trim().length > 0);
        const firstLine = (tLines[0] || '').trim();
        const parsed = parsePrismThoughtParts(firstLine);
        if (parsed && (parsed.duration || parsed.body)) {
          thoughtTime = parsed.duration || 'Thought';
          thoughtLead = parsed.body || '';
        } else {
          thoughtTime = 'Thought';
          thoughtLead = firstLine.replace(/^[○●▸▾]\s*/, '');
        }
        if (tLines.length > 1) {
          const firstLineLen = Array.from(tLines[0] || '').length;
          const restText = tLines.slice(1).join('\n').trimStart();
          if (restText) {
            const offset = firstLineLen + 1;
            const totalLen = Array.from(tText).length;
            const restSpans = slicePrismRuns(thoughtBlock.spans, offset, totalLen);
            const restAnsi = slicePrismRuns(thoughtBlock.ansiStyles, offset, totalLen);
            thoughtExtraHtml = `<div class="tp-work-thought-full">${renderPrismSpansHtml(restText, restSpans, restAnsi)}</div>`;
          }
        }
      }

      const hasTools = groupBlocks.length > 0 || extraSummaries.length > 0 || Boolean(liveInfo);
      const toolSummary = hasTools ? summarizePrismWorkTools(groupBlocks, extraSummaries, liveInfo) : null;
      const isLiveBlock = Boolean(toolSummary?.isLive);
      const canExpand = hasTools || Boolean(thoughtExtraHtml) || thoughtLead.length > 110;

      const dotThoughtCls = isLiveBlock ? 'is-live' : 'is-thought';
      const thoughtHtml = thoughtBlock
        ? `<div class="tp-work-thought">` +
          `<span class="tp-sdot ${dotThoughtCls}" aria-hidden="true"></span>` +
          `<span class="tp-work-time">${escapeHtml(thoughtTime)}</span>` +
          (thoughtLead ? `<span class="tp-work-text">${escapeHtml(thoughtLead)}</span>` : '') +
          `</div>`
        : '';

      if (!canExpand) {
        const el = document.createElement('div');
        el.className = 'tp-block tp-work-block is-static';
        el.innerHTML = thoughtHtml;
        frag.appendChild(el);
        i = j - 1;
        continue;
      }

      const work = document.createElement('details');
      work.className = 'tp-block tp-work-block';
      const workKey = `${surfaceKey || ''}|work|${i}|${(b.text || '').slice(0, 48)}`;
      const savedOpen = prismDetailsState.get(workKey);
      work.open = savedOpen !== undefined ? savedOpen : false;
      work.addEventListener('toggle', () => {
        prismDetailsState.set(workKey, work.open);
      });

      const summary = document.createElement('summary');
      summary.className = 'tp-work-summary';
      if (hasTools) {
        summary.innerHTML =
          thoughtHtml +
          `<div class="tp-work-meta${thoughtBlock ? '' : ' is-solo'}">` +
          `<span class="tp-work-counts">${toolSummary.html}</span>` +
          `<span class="tp-chevron" aria-hidden="true">▸</span>` +
          `</div>`;
      } else {
        summary.innerHTML =
          `<div class="tp-work-thought-row">` +
          thoughtHtml +
          `<span class="tp-chevron" aria-hidden="true">▸</span>` +
          `</div>`;
      }

      const body = document.createElement('div');
      body.className = 'tp-work-body';
      body.innerHTML = thoughtExtraHtml + groupRows.join('');
      if (body.innerHTML) {
        work.append(summary, body);
      } else {
        // Long single-line thought: expanding unclamps `.tp-work-thought` without an empty body separator
        work.classList.add('is-clamp-only');
        work.append(summary);
      }
      frag.appendChild(work);
      i = j - 1;
      continue;
    }

    if (role === 'progress') {
      const prog = b.progress || {};
      const pct =
        typeof prog.pct === 'number' && Number.isFinite(prog.pct)
          ? Math.max(0, Math.min(100, Math.round(prog.pct)))
          : null;
      const label = prog.label || text || 'Working…';
      const metaBits = [];
      if (prog.frac) metaBits.push(prog.frac);
      if (prog.rate) metaBits.push(prog.rate);
      if (prog.eta) metaBits.push(`ETA ${prog.eta}`);
      if (b.supersededFrames && b.supersededFrames > 0) {
        metaBits.push(`pruned ×${b.supersededFrames}`);
      }
      const el = document.createElement('div');
      el.className = 'tp-block tp-progress';
      el.innerHTML =
        `<div class="tp-progress-head"><span class="tp-progress-label">${escapeHtml(label)}</span>${pct !== null ? `<span class="tp-progress-pct">${pct}%</span>` : ''}</div>` +
        `<div class="tp-progress-track"><div class="tp-progress-fill${pct === null ? ' is-indeterminate' : ''}"${pct !== null ? ` style="width:${pct}%"` : ''}></div></div>` +
        (metaBits.length > 0
          ? `<div class="tp-progress-meta">${metaBits.map((m) => `<span>${escapeHtml(m)}</span>`).join('<span aria-hidden="true">·</span>')}</div>`
          : '');
      frag.appendChild(el);
      continue;
    }

    if ((role === 'http_log' || role === 'heartbeat') && b.coalesceCount && b.coalesceCount > 1) {
      const details = document.createElement('details');
      details.className = 'tp-block tp-coalesced';
      const saved = prismDetailsState.get(detailKey);
      details.open = saved !== undefined ? saved : false;
      details.addEventListener('toggle', () => {
        prismDetailsState.set(detailKey, details.open);
      });
      let latencyLabel = '';
      if (Array.isArray(b.latenciesMs) && b.latenciesMs.length > 0) {
        const minMs = Math.min(...b.latenciesMs);
        const maxMs = Math.max(...b.latenciesMs);
        latencyLabel = minMs === maxMs ? `${Math.round(minMs)}ms` : `${Math.round(minMs)}–${Math.round(maxMs)}ms`;
      }
      const dotCls = role === 'heartbeat' ? 'tp-inline-dot-good' : 'tp-inline-dot-muted';
      const summary = document.createElement('summary');
      summary.innerHTML =
        `<span class="tp-chevron" aria-hidden="true">▸</span>` +
        `<span class="tp-inline-dot ${dotCls}" style="margin-top:0" aria-hidden="true"></span>` +
        `<span class="tp-summary-preview">${renderPrismSpansHtml(text, b.spans, b.ansiStyles)}</span>` +
        (latencyLabel ? `<span class="tp-coalesce-latency">${escapeHtml(latencyLabel)}</span>` : '') +
        `<span class="tp-coalesce-count">×${b.coalesceCount}</span>`;
      const ul = document.createElement('ul');
      ul.className = 'tp-coalesced-list';
      const items = Array.isArray(b.coalescedItems) && b.coalescedItems.length > 0 ? b.coalescedItems : [text];
      for (const item of items) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
      details.append(summary, ul);
      frag.appendChild(details);
      continue;
    }

    if (role === 'warning' || role === 'error') {
      const isErr = role === 'error';
      const cls = isErr ? 'tp-err' : 'tp-warn';
      const tag = isErr ? 'Error' : 'Warn';
      const tagCls = isErr ? 'tp-tag-err' : 'tp-tag-warn';
      const lines = text.split('\n');
      if (b.collapse && lines.length > 3) {
        const details = document.createElement('details');
        details.className = `tp-block ${cls} tp-collapsible-alert`;
        const saved = prismDetailsState.get(detailKey);
        details.open = saved !== undefined ? saved : false;
        details.addEventListener('toggle', () => {
          prismDetailsState.set(detailKey, details.open);
        });
        const summary = document.createElement('summary');
        summary.innerHTML =
          `<span class="tp-chevron" aria-hidden="true">▸</span>` +
          `<span class="tp-tag ${tagCls}">${tag}</span>` +
          `<span class="tp-summary-preview">${escapeHtml(lines[0])}</span>`;
        const pre = document.createElement('pre');
        pre.className = 'tp-alert-detail';
        pre.innerHTML = renderPrismSpansHtml(text, b.spans, b.ansiStyles);
        details.append(summary, pre);
        frag.appendChild(details);
      } else {
        const el = document.createElement('div');
        el.className = `tp-block ${cls}`;
        el.innerHTML = `${buildPrismMetaRowHtml(b, tag, tagCls)}<div>${renderPrismSpansHtml(text, b.spans, b.ansiStyles)}</div>`;
        frag.appendChild(el);
      }
      continue;
    }

    if (role === 'code_diff') {
      const pre = document.createElement('pre');
      pre.className = 'tp-block tp-code';
      const lines = text.split('\n');
      let pos = 0;
      const lineHtml = lines
        .map((ln) => {
          const lnLen = Array.from(ln).length;
          const lnSpans = slicePrismRuns(b.spans, pos, pos + lnLen);
          const lnAnsi = slicePrismRuns(b.ansiStyles, pos, pos + lnLen);
          pos += lnLen + 1;
          let lineCls = 'tp-code-line';
          if (ln.startsWith('+') && !ln.startsWith('+++')) lineCls += ' tp-code-add';
          else if (ln.startsWith('-') && !ln.startsWith('---')) lineCls += ' tp-code-del';
          else if (ln.startsWith('@@')) lineCls += ' tp-code-hunk';
          const contentHtml = ln ? renderPrismSpansHtml(ln, lnSpans, lnAnsi) : ' ';
          return `<span class="${lineCls}">${contentHtml}</span>`;
        })
        .join('');
      pre.innerHTML = lineHtml;
      frag.appendChild(pre);
      continue;
    }

    if (role === 'table') {
      const tbl = b.table;
      if (tbl && Array.isArray(tbl.rows) && tbl.rows.length > 0) {
        const wrap = document.createElement('div');
        wrap.className = 'tp-block tp-table-wrap';
        const alignments = Array.isArray(tbl.alignments) ? tbl.alignments : [];
        let tableHtml = '<table class="tp-table">';
        if (Array.isArray(tbl.headers) && tbl.headers.length > 0) {
          tableHtml += '<thead><tr>';
          for (let ci = 0; ci < tbl.headers.length; ci++) {
            const cls = alignments[ci] === 'right' ? ' class="is-right"' : '';
            tableHtml += `<th${cls}>${escapeHtml(tbl.headers[ci])}</th>`;
          }
          tableHtml += '</tr></thead>';
        }
        tableHtml += '<tbody>';
        for (const row of tbl.rows) {
          tableHtml += '<tr>';
          for (let ci = 0; ci < row.length; ci++) {
            const cls = alignments[ci] === 'right' ? ' class="is-right"' : '';
            tableHtml += `<td${cls}>${escapeHtml(row[ci])}</td>`;
          }
          tableHtml += '</tr>';
        }
        tableHtml += '</tbody></table>';
        wrap.innerHTML = tableHtml;
        frag.appendChild(wrap);
      } else {
        const pre = document.createElement('pre');
        pre.className = 'tp-block tp-code';
        pre.innerHTML = renderPrismSpansHtml(text, b.spans, b.ansiStyles);
        frag.appendChild(pre);
      }
      continue;
    }

    if (role === 'log_entry' || role === 'http_log' || role === 'heartbeat') {
      const el = document.createElement('div');
      el.className = 'tp-block tp-log';
      el.innerHTML = `${buildPrismMetaRowHtml(b, null, '')}<div>${renderPrismSpansHtml(text, b.spans, b.ansiStyles)}</div>`;
      frag.appendChild(el);
      continue;
    }

    // Default: prose or native v5 list_item
    const p = document.createElement('div');
    const listMatch = TP_PROSE_LIST_PARTS_RE.exec(text);
    const nativeListLevel =
      role === 'list_item' && typeof b.listItem?.level === 'number'
        ? Math.min(3, Math.max(0, b.listItem.level))
        : 0;
    const indentLevel = Math.max(nativeListLevel, indentLevels[i] || 0);
    const metaHtml = buildPrismMetaRowHtml(b, null, '');
    if (listMatch) {
      const marker = b.listItem?.marker || listMatch[2];
      const bodyText = listMatch[4];
      const markerStart = Array.from(listMatch[1]).length;
      const markerEnd = markerStart + Array.from(listMatch[2]).length;
      const bodyStart = markerEnd + Array.from(listMatch[3]).length;
      const totalLen = Array.from(text).length;
      const markerAnsi = slicePrismRuns(b.ansiStyles, markerStart, markerEnd);
      const bodySpans = slicePrismRuns(b.spans, bodyStart, totalLen);
      const bodyAnsi = slicePrismRuns(b.ansiStyles, bodyStart, totalLen);
      const isNum = b.listItem ? Boolean(b.listItem.ordered) : /^\d/.test(marker);
      const markerTone = markerAnsi.find((st) => st.tone && TP_ANSI_TONES.has(st.tone))?.tone;
      const markerCls = [
        'tp-list-marker',
        isNum ? 'is-num' : 'is-bullet',
        markerTone ? `tp-ansi-${markerTone}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const listClasses = ['tp-block', 'tp-prose', 'tp-prose-list-item'];
      if (b.isDim) listClasses.push('tp-is-dim');
      if (isNum) listClasses.push('is-ordered');
      if (indentLevel > 0) listClasses.push('is-nested');
      p.className = listClasses.join(' ');
      if (indentLevel > 0) {
        p.style.setProperty('--tp-indent-level', String(indentLevel));
      }
      p.innerHTML =
        `${metaHtml}` +
        `<span class="${markerCls}" aria-hidden="true">${escapeHtml(marker)}</span>` +
        `<div class="tp-list-body">${renderPrismProseHtml(bodyText, bodySpans, bodyAnsi, { isListBody: true })}</div>`;
    } else {
      const isTip = TP_TIP_LINE_RE.test(text.trim());
      const isHeading = !isTip && isPrismSectionHeading(visible, i, false);
      p.className = isTip
        ? 'tp-block tp-prose tp-tip'
        : isHeading
          ? 'tp-block tp-prose tp-prose-heading'
          : 'tp-block tp-prose';
      if (b.isDim && !isHeading) {
        p.classList.add('tp-is-dim');
      }
      if (indentLevel > 0 && !isHeading && !isTip) {
        p.style.setProperty('--tp-indent-level', String(indentLevel));
        p.classList.add('tp-prose-indented');
      }
      p.innerHTML = `${metaHtml}${renderPrismProseHtml(text, b.spans, b.ansiStyles)}`;
    }
    frag.appendChild(p);
  }

  if (stats) {
    const caption = document.createElement('div');
    caption.className = 'tp-footer-caption';
    const ms = typeof stats.timingMs === 'number' ? `${Math.round(stats.timingMs)} ms` : '';
    const bits = [
      formatTermPrismModelLabel(stats.model),
      `${visible.length} ${visible.length === 1 ? 'block' : 'blocks'}`,
      stats.cacheHit ? 'cached' : ms,
    ].filter(Boolean);
    caption.textContent = bits.join(' · ');
    frag.appendChild(caption);
  }

  els.prismOutput.replaceChildren(frag);
  if (wasPinned && appState.renderMode === 'prism' && els.terminalScroll) {
    els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
  }
}

function renderPrismFrame(payload) {
  if (!payload || payload.surfaceRef !== appState.selectedSurface) return;
  if (
    typeof payload.selectionGen === 'number' &&
    payload.selectionGen !== appState.selectionGen
  ) {
    return;
  }
  handleBridgeEpoch(payload.epoch);
  if (
    typeof payload.rev === 'number' &&
    appState.lastPrismSurface === payload.surfaceRef &&
    (payload.rev < appState.lastPrismRev ||
      (payload.rev === appState.lastPrismRev &&
        appState.lastPrismHash === (payload.hash || null) &&
        !appState.prismShowingPlaceholder))
  ) {
    return;
  }
  appState.lastPrismSurface = payload.surfaceRef;
  appState.lastPrismHash = payload.hash || null;
  if (typeof payload.rev === 'number') appState.lastPrismRev = payload.rev;
  appState.prismBusy = false;

  const cacheKey = getCanonicalSurfaceKey(payload.surfaceRef, appState.selectedWorkspace);
  cacheSurfacePrism(cacheKey, {
    hash: payload.hash || null,
    blocks: payload.blocks || [],
    stats: payload.stats || null,
  });

  if (appState.renderMode === 'prism') {
    syncRenderModeUI();
    renderPrismBlocks(payload.blocks, payload.stats, cacheKey);
  }
}

async function requestPrismParseForCurrentSurface({ forceSetup = false } = {}) {
  if (!appState.selectedSurface || appState.renderMode !== 'prism') return;
  const targetSurface = appState.selectedSurface;
  const targetWorkspace = appState.selectedWorkspace;
  const targetGen = appState.selectionGen;
  const cacheKey = getCanonicalSurfaceKey(targetSurface, targetWorkspace);

  if (appState.prismParseAbortController) {
    appState.prismParseAbortController.abort();
  }
  const ac = new AbortController();
  appState.prismParseAbortController = ac;
  appState.prismBusy = true;
  syncRenderModeUI();

  try {
    let status = appState.termprismStatus;
    if (!status || forceSetup) {
      status = await apiFetch('/api/termprism/status', { signal: ac.signal });
      appState.termprismStatus = status;
    }

    if (!status?.available) {
      const modelLabel = formatTermPrismModelLabel(status?.model);
      renderPrismLoading(`Downloading ${modelLabel} (2.88 MB)…`);
      showToast(`Downloading ${modelLabel} on your Mac…`);
      const setupRes = await apiFetch('/api/termprism/setup', {
        method: 'POST',
        signal: ac.signal,
        body: JSON.stringify({}),
      });
      appState.termprismStatus = setupRes;
      if (!setupRes?.available) {
        throw new Error(setupRes?.error || 'TermPrism assets could not be installed');
      }
      showToast(`${formatTermPrismModelLabel(setupRes?.model || status?.model)} ready`);
    }

    if (
      appState.renderMode !== 'prism' ||
      appState.selectedSurface !== targetSurface ||
      appState.selectionGen !== targetGen
    ) {
      return;
    }

    const text = getCurrentScreenTextForPrism();
    if (!text.trim()) {
      // Wait for live SSE screen + prism frames once connected
      renderPrismLoading('Waiting for terminal output…');
      return;
    }

    let currentPaneWidth = null;
    const workspaces = appState.state?.workspaces;
    if (Array.isArray(workspaces)) {
      for (const ws of workspaces) {
        const surf = Array.isArray(ws?.surfaces)
          ? ws.surfaces.find((s) => s && s.ref === targetSurface)
          : null;
        if (surf && typeof surf.columns === 'number' && surf.columns > 0) {
          currentPaneWidth = surf.columns;
          break;
        }
      }
    }

    const parsed = await apiFetch('/api/termprism/parse', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({
        surface: targetSurface,
        text,
        ...(currentPaneWidth ? { paneWidth: currentPaneWidth } : {}),
      }),
    });

    if (
      appState.renderMode !== 'prism' ||
      appState.selectedSurface !== targetSurface ||
      appState.selectionGen !== targetGen
    ) {
      return;
    }

    cacheSurfacePrism(cacheKey, {
      hash: parsed.hash || null,
      blocks: parsed.blocks || [],
      stats: parsed.stats || null,
    });
    appState.lastPrismSurface = targetSurface;
    appState.lastPrismHash = parsed.hash || null;
    renderPrismBlocks(parsed.blocks, parsed.stats, cacheKey);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (appState.renderMode !== 'prism' || appState.selectedSurface !== targetSurface) return;
    const msg = err?.message || 'TermPrism failed to load';
    showToast(msg);
    if (appState.prismShowingPlaceholder) {
      renderPrismError(msg);
    }
  } finally {
    if (appState.prismParseAbortController === ac) {
      appState.prismParseAbortController = null;
    }
    appState.prismBusy = false;
    syncRenderModeUI();
  }
}

async function setRenderMode(nextMode) {
  const safeMode = VALID_RENDER_MODES.includes(nextMode) ? nextMode : 'classic';
  if (appState.renderMode === safeMode) return;
  const wasPinned = appState.pinnedBottom;
  appState.renderMode = safeMode;
  localStorage.setItem('cmux_render_mode', safeMode);

  if (safeMode === 'classic') {
    if (appState.prismParseAbortController) {
      appState.prismParseAbortController.abort();
      appState.prismParseAbortController = null;
    }
    appState.prismBusy = false;
    syncRenderModeUI();
    if (wasPinned && els.terminalScroll) {
      els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
    }
    if (appState.selectedSurface) {
      void syncStreamSelection();
    }
    return;
  }

  // Switching to Prism
  syncRenderModeUI();
  const cacheKey = getCanonicalSurfaceKey(appState.selectedSurface, appState.selectedWorkspace);
  const cached = cacheKey ? surfacePrismCache.get(cacheKey) : null;
  if (cached && Array.isArray(cached.blocks) && cached.blocks.length > 0) {
    renderPrismBlocks(cached.blocks, cached.stats, cacheKey);
  } else {
    renderPrismLoading(`Structuring terminal with ${formatTermPrismModelLabel(appState.termprismStatus?.model)}…`);
  }

  if (appState.selectedSurface) {
    const sseLive =
      Boolean(appState.eventSource) &&
      appState.eventSource.readyState === EventSource.OPEN &&
      Boolean(appState.sseClientId);
    const prismReady = Boolean(appState.termprismStatus?.available);
    if (sseLive && prismReady) {
      // Live SSE fast-path: /api/events/select triggers bridge-side parse from cached snapshot (no screen upload)
      appState.prismBusy = true;
      syncRenderModeUI();
      void syncStreamSelection();
    } else {
      void syncStreamSelection();
      void requestPrismParseForCurrentSurface();
    }
  }
}

function renderScreen(screen) {
  if (!screen || screen.surfaceRef !== appState.selectedSurface) return;
  if (
    typeof screen.selectionGen === 'number' &&
    screen.selectionGen !== appState.selectionGen
  ) {
    return;
  }
  handleBridgeEpoch(screen.epoch);
  const confirmKey = getCanonicalSurfaceKey(screen.surfaceRef, appState.selectedWorkspace);
  if (typeof screen.rev === 'number') {
    if (screen.rev < appState.lastScreenRev) return;
    if (
      screen.rev === appState.lastScreenRev &&
      appState.screenConfirmedFor === confirmKey &&
      !appState.terminalShowingPlaceholder
    ) {
      return;
    }
    appState.lastScreenRev = screen.rev;
  }

  const wasConfirmed = Boolean(confirmKey) && appState.screenConfirmedFor === confirmKey;
  appState.consecutiveScreenErrors = 0;
  appState.screenConfirmedFor = confirmKey;
  appState.screenFetchedAt = screen.fetchedAt || new Date().toISOString();

  const nextText = screen.text || '';
  const nextLines = nextText ? nextText.split('\n') : [];
  appState.screenText = nextText;
  appState.terminalLines = nextLines;
  cacheSurfaceLines(confirmKey, nextLines);

  if (nextLines.length === 0) {
    appState.pendingTerminalFullSync = true;
    appState.pendingTerminalDirty = false;
  } else {
    appState.pendingTerminalDirty = true;
  }
  scheduleTerminalCommit();

  if (!wasConfirmed) {
    renderSurfaceHeader();
    syncControlLockState();
  }

  if (
    appState.renderMode === 'prism' &&
    appState.prismShowingPlaceholder &&
    !appState.prismBusy &&
    appState.termprismStatus &&
    !appState.termprismStatus.available
  ) {
    void requestPrismParseForCurrentSurface();
  }
}

function triggerDeltaResync() {
  clearConfirmedScreen();
  if (appState.resyncInFlight || !appState.selectedSurface) return;
  appState.resyncInFlight = true;
  appState.lastScreenRev = 0;
  void (async () => {
    try {
      if (
        appState.eventSource &&
        appState.eventSource.readyState === EventSource.OPEN &&
        appState.sseClientId
      ) {
        await syncStreamSelection();
      } else {
        await fetchScreenOnce();
      }
    } finally {
      appState.resyncInFlight = false;
    }
  })();
}

function renderScreenDelta(delta) {
  if (!delta || delta.surfaceRef !== appState.selectedSurface) return;
  if (
    typeof delta.selectionGen === 'number' &&
    delta.selectionGen !== appState.selectionGen
  ) {
    return;
  }

  // Verify epoch & baseRev continuity; fall back to clean full resync on any gap
  if (
    (delta.epoch && appState.bridgeEpoch && delta.epoch !== appState.bridgeEpoch) ||
    delta.baseRev !== appState.lastScreenRev ||
    appState.terminalShowingPlaceholder
  ) {
    triggerDeltaResync();
    return;
  }

  const dropHead = delta.dropHead || 0;
  const start = delta.start;
  const deleteCount = delta.deleteCount;
  const insertLines = Array.isArray(delta.insertLines) ? delta.insertLines : [];

  if (
    dropHead < 0 ||
    dropHead > appState.terminalLines.length ||
    start < 0 ||
    deleteCount < 0 ||
    start + deleteCount > appState.terminalLines.length - dropHead
  ) {
    triggerDeltaResync();
    return;
  }

  if (dropHead > 0) {
    appState.terminalLines.splice(0, dropHead);
  }
  appState.terminalLines.splice(start, deleteCount, ...insertLines);
  if (typeof delta.totalLines === 'number' && appState.terminalLines.length !== delta.totalLines) {
    triggerDeltaResync();
    return;
  }

  appState.lastScreenRev = delta.rev;
  appState.consecutiveScreenErrors = 0;
  appState.screenFetchedAt = delta.fetchedAt || new Date().toISOString();
  const confirmKey = getCanonicalSurfaceKey(delta.surfaceRef, appState.selectedWorkspace);
  appState.screenConfirmedFor = confirmKey;
  cacheSurfaceLines(confirmKey, appState.terminalLines);
  appState.pendingTerminalDirty = true;
  scheduleTerminalCommit();
}

function clearSseWatchdogs() {
  if (appState.sseConnectTimer) {
    clearTimeout(appState.sseConnectTimer);
    appState.sseConnectTimer = null;
  }
  if (appState.sseLivenessTimer) {
    clearTimeout(appState.sseLivenessTimer);
    appState.sseLivenessTimer = null;
  }
  if (appState.quickResumeTimer) {
    clearTimeout(appState.quickResumeTimer);
    appState.quickResumeTimer = null;
  }
  if (appState.selectSseVerifyTimer) {
    clearTimeout(appState.selectSseVerifyTimer);
    appState.selectSseVerifyTimer = null;
  }
}

function resetSseLivenessTimer(streamGen) {
  if (streamGen !== appState.sseGen || !appState.sseHeartbeatMs) return;
  connTelem.lastPingAt = Date.now();
  if (appState.quickResumeTimer) {
    clearTimeout(appState.quickResumeTimer);
    appState.quickResumeTimer = null;
  }
  if (appState.selectSseVerifyTimer) {
    clearTimeout(appState.selectSseVerifyTimer);
    appState.selectSseVerifyTimer = null;
  }
  if (appState.sseLivenessTimer) {
    clearTimeout(appState.sseLivenessTimer);
    appState.sseLivenessTimer = null;
  }
  const timeoutMs = Math.max(SSE_LIVENESS_MIN_MS, appState.sseHeartbeatMs * 2 + 8000);
  appState.sseLivenessTimer = setTimeout(() => {
    appState.sseLivenessTimer = null;
    if (streamGen !== appState.sseGen || document.hidden) return;
    const sec = Math.round(timeoutMs / 1000);
    connTelem.lastReason = `No heartbeat for ${sec}s`;
    recordConnEvent('stale', `No ping/data for ${sec}s — reconnecting`, 'warn');
    connectStream({ isRetry: true, reason: `liveness timeout (${sec}s)` });
  }, timeoutMs);
}

function scheduleReconnect(reason) {
  if (
    document.hidden ||
    !els.authOverlay.classList.contains('hidden') ||
    !els.forbiddenBanner.classList.contains('hidden')
  ) {
    return;
  }
  if (!navigator.onLine) {
    connTelem.lastReason = 'Device offline';
    recordConnEvent('offline', 'Waiting for device network', 'err');
    setConnPhase('offline', { reason: 'Device offline', nextRetryAt: null });
    return;
  }
  appState.reconnectAttempt += 1;
  connTelem.attempt = appState.reconnectAttempt;
  if (reason) connTelem.lastReason = reason;
  if (appState.reconnectTimer) return;
  const attempt = appState.reconnectAttempt;
  const delayMs =
    attempt === 1
      ? 450
      : Math.min(8000, Math.round(600 * Math.pow(1.75, Math.max(0, attempt - 1))));
  const nextRetryAt = Date.now() + delayMs;
  recordConnEvent(
    'wait',
    `Retry #${attempt + 1} in ${formatDurationShort(delayMs)}${reason ? ` (${reason})` : ''}`,
    'warn'
  );
  setConnPhase('backoff', { reason: reason || connTelem.lastReason, nextRetryAt });
  appState.reconnectTimer = setTimeout(() => {
    appState.reconnectTimer = null;
    connTelem.nextRetryAt = null;
    if (
      !document.hidden &&
      els.authOverlay.classList.contains('hidden') &&
      els.forbiddenBanner.classList.contains('hidden')
    ) {
      connectStream({ isRetry: true, reason: 'backoff elapsed' });
    }
  }, delayMs);
}

function disconnectStream({ disarm = true } = {}) {
  appState.sseGen++;
  clearSseWatchdogs();
  if (appState.reconnectTimer) {
    clearTimeout(appState.reconnectTimer);
    appState.reconnectTimer = null;
  }
  connTelem.nextRetryAt = null;
  connTelem.connectTimeoutAt = null;
  if (appState.selectAbortController) {
    appState.selectAbortController.abort();
    appState.selectAbortController = null;
  }
  if (appState.healthProbeAbortController) {
    appState.healthProbeAbortController.abort();
    appState.healthProbeAbortController = null;
    appState.healthProbeInFlight = false;
  }
  if (appState.eventSource) {
    appState.eventSource.close();
    appState.eventSource = null;
  }
  appState.sseClientId = null;
  appState.sseHeartbeatMs = null;
  if (disarm) {
    appState.screenConfirmedFor = null;
    syncControlLockState();
  }
}

async function probeAuthOnStreamError(triggerReason) {
  if (appState.healthProbeInFlight || document.hidden) return;
  if (!navigator.onLine) {
    scheduleReconnect('Device offline');
    return;
  }
  appState.healthProbeInFlight = true;
  const probeGen = appState.sseGen;
  const ac = new AbortController();
  appState.healthProbeAbortController = ac;
  const startedAt = Date.now();
  let timedOut = false;
  const probeTimer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, HEALTH_PROBE_TIMEOUT_MS);
  setConnPhase('probing', { reason: triggerReason || connTelem.lastReason });
  recordConnEvent('probe', `Checking /api/health (${HEALTH_PROBE_TIMEOUT_MS / 1000}s limit)`);
  let nextReason = triggerReason || connTelem.lastReason;
  try {
    const res = await fetch(`/api/health?_t=${Date.now()}`, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: ac.signal,
    });
    const rtt = Date.now() - startedAt;
    const data = await res.json().catch(() => ({}));
    if (probeGen !== appState.sseGen) return;
    connTelem.lastHealthStatus = `HTTP ${res.status}`;
    connTelem.lastHealthMs = rtt;
    recordConnEvent('probe', `Health HTTP ${res.status} in ${rtt}ms`, res.ok ? 'ok' : 'warn');
    if (res.ok || data.bridgeVersion || data.bridgeEpoch) {
      updateBridgeVersion(data.bridgeVersion);
    }
    if (res.status === 403 || data.authCode === 'forbidden_user') {
      setConnPhase('forbidden', { reason: 'Forbidden (403)' });
      showForbidden(data.error);
      return;
    }
    if (data.authRequired && !data.authenticated) {
      setConnPhase('locked', { reason: 'Auth required' });
      showAuthPrompt(data.authCode === 'session_expired' ? 'Session expired. Sign in again.' : '');
      return;
    }
    if (!res.ok) {
      nextReason = `Health HTTP ${res.status} (${rtt}ms)`;
    } else {
      nextReason = `${triggerReason || 'SSE error'} · health ok (${rtt}ms)`;
    }
  } catch (err) {
    const rtt = Date.now() - startedAt;
    const errMsg = timedOut
      ? `Health timed out (${Math.round(HEALTH_PROBE_TIMEOUT_MS / 1000)}s)`
      : `Health failed (${err?.message || 'network'})`;
    connTelem.lastHealthStatus = timedOut ? 'Timeout' : 'Network err';
    connTelem.lastHealthMs = rtt;
    nextReason = errMsg;
    recordConnEvent('probe', `${errMsg} after ${rtt}ms`, 'err');
  } finally {
    clearTimeout(probeTimer);
    if (appState.healthProbeAbortController === ac) {
      appState.healthProbeAbortController = null;
      appState.healthProbeInFlight = false;
    }
  }

  if (probeGen !== appState.sseGen) return;
  scheduleReconnect(nextReason);
}

async function syncStreamSelection() {
  if (!appState.eventSource || appState.eventSource.readyState !== EventSource.OPEN || !appState.sseClientId) {
    if (!appState.eventSource && !document.hidden) {
      connectStream({ reason: 'selection sync' });
    }
    return;
  }

  if (appState.selectAbortController) {
    appState.selectAbortController.abort();
  }
  const ac = new AbortController();
  appState.selectAbortController = ac;
  const targetGen = appState.selectionGen;
  const targetSurface = appState.selectedSurface;
  const streamGen = appState.sseGen;
  const ssePingBaseline = connTelem.lastPingAt || 0;
  let timedOut = false;
  const selectTimer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, SELECT_REQUEST_TIMEOUT_MS);

  try {
    const res = await apiFetch('/api/events/select', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({
        clientId: appState.sseClientId,
        workspace: appState.selectedWorkspace,
        surface: targetSurface,
        lines: 200,
        prism: appState.renderMode === 'prism',
        selectionGen: targetGen,
      }),
    });
    if (res?.bridgeEpoch) {
      handleBridgeEpoch(res.bridgeEpoch);
    }
    if (targetGen === appState.selectionGen && targetSurface && targetSurface === appState.selectedSurface) {
      if (res?.screen) {
        renderScreen(res.screen);
      }
      if (res?.prismFrame) {
        renderPrismFrame(res.prismFrame);
      }
      if (res?.screenError && appState.terminalShowingPlaceholder) {
        const subEl = els.terminalOutput.querySelector('.term-loading-sub');
        if (subEl) {
          const isRateLimit = /rate[\s_-]?limit/i.test(res.screenError);
          subEl.textContent = isRateLimit
            ? 'Waiting for cmux rate limit… retrying'
            : `Retrying… (${res.screenError})`;
        }
      }
      // Verify the live SSE socket actually delivers the matching push; if the pipe went
      // half-open over Tailscale/DERP, recycle it in 2.5s instead of waiting 38s.
      if (
        streamGen === appState.sseGen &&
        !document.hidden &&
        (connTelem.lastPingAt || 0) <= ssePingBaseline
      ) {
        if (appState.selectSseVerifyTimer) {
          clearTimeout(appState.selectSseVerifyTimer);
        }
        appState.selectSseVerifyTimer = setTimeout(() => {
          appState.selectSseVerifyTimer = null;
          if (streamGen !== appState.sseGen || document.hidden) return;
          if ((connTelem.lastPingAt || 0) > ssePingBaseline) return;
          recordConnEvent('stale', 'SSE silent after select — reconnecting', 'warn');
          connectStream({ isRetry: true, reason: 'SSE silent after select' });
        }, SELECT_SSE_VERIFY_MS);
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError' && !timedOut) return;
    if (targetGen !== appState.selectionGen) return;
    const why = timedOut ? 'select timed out (8s)' : `select error (${err?.message || 'failed'})`;
    recordConnEvent('select', `${why} — reconnecting`, 'warn');
    // Active SSE stream disappeared or stalled — reconnect cleanly
    connectStream({ isRetry: true, reason: why });
  } finally {
    clearTimeout(selectTimer);
    if (appState.selectAbortController === ac) {
      appState.selectAbortController = null;
    }
  }
}

function connectStream({ isRetry = false, reason = '' } = {}) {
  if (document.hidden) return;
  disconnectStream({ disarm: true });
  appState.lastScreenRev = 0;
  if (!isRetry) {
    appState.reconnectAttempt = 0;
  }
  if (!navigator.onLine) {
    connTelem.lastReason = 'Device offline';
    recordConnEvent('offline', 'Cannot connect — device offline', 'err');
    setConnPhase('offline', { reason: 'Device offline' });
    return;
  }

  const attemptNum = isRetry ? appState.reconnectAttempt + 1 : 1;
  connTelem.attempt = attemptNum;
  const connectStartedAt = Date.now();
  connTelem.connectStartedAt = connectStartedAt;
  connTelem.openedAt = null;
  connTelem.readyAt = null;

  const params = new URLSearchParams({
    brief: '0',
    delta: '1',
    events: '0',
    prism: appState.renderMode === 'prism' ? '1' : '0',
    selectionGen: String(appState.selectionGen),
    tabId: TAB_ID,
    _t: String(connectStartedAt),
  });
  if (appState.lastSseClientId) {
    params.set('replace', appState.lastSseClientId);
  }
  if (appState.selectedWorkspace) params.set('workspace', appState.selectedWorkspace);
  if (appState.selectedSurface) {
    params.set('surface', appState.selectedSurface);
    params.set('lines', '200');
  }
  const url = `/api/events?${params.toString()}`;
  const streamGen = appState.sseGen;

  const timeoutStepIdx = Math.min(
    Math.max(0, attemptNum - 1),
    SSE_CONNECT_TIMEOUT_STEPS_MS.length - 1
  );
  const connectTimeoutMs = SSE_CONNECT_TIMEOUT_STEPS_MS[timeoutStepIdx];

  recordConnEvent(
    'open',
    `Attempt #${attemptNum}${reason ? ` (${reason})` : ''}${appState.lastSseClientId ? ` replace=${appState.lastSseClientId.slice(0, 6)}` : ''} · ${Math.round(connectTimeoutMs / 1000)}s limit`
  );
  setConnPhase('opening', { connectTimeoutAt: connectStartedAt + connectTimeoutMs });

  const es = new EventSource(url);
  appState.eventSource = es;

  let httpOpened = false;
  let readyReceived = false;

  const armConnectTimeout = (budgetMs) => {
    if (appState.sseConnectTimer) {
      clearTimeout(appState.sseConnectTimer);
      appState.sseConnectTimer = null;
    }
    appState.sseConnectTimer = setTimeout(() => {
      appState.sseConnectTimer = null;
      if (appState.eventSource !== es || streamGen !== appState.sseGen || document.hidden) return;
      const timeoutSec = (budgetMs / 1000).toFixed(1).replace(/\.0$/, '');
      const why = httpOpened
        ? `No ready frame (${timeoutSec}s after HTTP 200)`
        : `Handshake timed out (${timeoutSec}s)`;
      connTelem.lastReason = why;
      recordConnEvent(
        'timeout',
        `${why} · readyState=${es.readyState}`,
        'err'
      );
      // Stalled handshake (common right after iOS wake or over high-RTT DERP relay)
      disconnectStream({ disarm: true });
      if (appState.reconnectAttempt > 0 && appState.reconnectAttempt % 3 === 0) {
        void probeAuthOnStreamError(why);
      } else {
        scheduleReconnect(why);
      }
    }, budgetMs);
  };

  es.onopen = () => {
    if (appState.eventSource !== es || streamGen !== appState.sseGen) return;
    httpOpened = true;
    const openMs = Date.now() - connectStartedAt;
    connTelem.openedAt = Date.now();
    if (!readyReceived) {
      recordConnEvent('http', `HTTP 200 opened in ${openMs}ms — awaiting ready`, 'ok');
      setConnPhase('open_wait_ready', {
        connectTimeoutAt: Date.now() + SSE_READY_AFTER_OPEN_TIMEOUT_MS,
      });
      armConnectTimeout(SSE_READY_AFTER_OPEN_TIMEOUT_MS);
    }
  };

  armConnectTimeout(connectTimeoutMs);

  es.addEventListener('ready', (ev) => {
    if (streamGen !== appState.sseGen) return;
    readyReceived = true;
    if (appState.sseConnectTimer) {
      clearTimeout(appState.sseConnectTimer);
      appState.sseConnectTimer = null;
    }
    const readyMs = Date.now() - connectStartedAt;
    connTelem.readyAt = Date.now();
    connTelem.lastReadyMs = readyMs;
    connTelem.lastPingAt = Date.now();
    appState.reconnectAttempt = 0;
    connTelem.attempt = 0;
    try {
      const payload = JSON.parse(ev.data);
      appState.sseClientId = payload.clientId || null;
      if (appState.sseClientId) {
        appState.lastSseClientId = appState.sseClientId;
      }
      appState.sseHeartbeatMs =
        typeof payload.heartbeatMs === 'number' && payload.heartbeatMs > 0
          ? payload.heartbeatMs
          : null;
      const hbNote = appState.sseHeartbeatMs ? `hb=${Math.round(appState.sseHeartbeatMs / 1000)}s` : 'hb=legacy';
      recordConnEvent(
        'ready',
        `Ready in ${readyMs}ms (${hbNote}${appState.sseClientId ? `, id=${appState.sseClientId.slice(0, 6)}` : ''})`,
        'ok'
      );
      setConnPhase('syncing');
      resetSseLivenessTimer(streamGen);
      handleBridgeEpoch(payload.bridgeEpoch);
      updateBridgeVersion(payload.bridgeVersion);
      if (typeof payload.authRequired === 'boolean') {
        appState.authRequired = payload.authRequired;
        els.logoutBtn.classList.toggle('hidden', !appState.authRequired);
      }
      if (payload.caffeinate) {
        renderCaffeinateButton(payload.caffeinate);
      }
      if (payload.termprism) {
        appState.termprismStatus = payload.termprism;
      }
      void refreshPushSubscriptionState({ syncWithServer: true });
      els.authOverlay.classList.add('hidden');
      if (
        typeof payload.selectionGen === 'number' &&
        payload.selectionGen !== appState.selectionGen
      ) {
        void syncStreamSelection();
      }
    } catch {
      // ignore malformed ready frame
    }
  });

  es.addEventListener('ping', () => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
  });

  es.addEventListener('state', (ev) => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
    try {
      renderSnapshot(JSON.parse(ev.data));
    } catch {
      // ignore malformed frame
    }
  });

  es.addEventListener('screen', (ev) => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
    try {
      renderScreen(JSON.parse(ev.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener('screen_delta', (ev) => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
    try {
      renderScreenDelta(JSON.parse(ev.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener('prism', (ev) => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
    try {
      renderPrismFrame(JSON.parse(ev.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener('prism_error', (ev) => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
    try {
      const payload = JSON.parse(ev.data);
      if (
        payload.surfaceRef === appState.selectedSurface &&
        (payload.selectionGen === undefined || payload.selectionGen === appState.selectionGen)
      ) {
        appState.prismBusy = false;
        syncRenderModeUI();
        if (appState.renderMode === 'prism' && appState.prismShowingPlaceholder) {
          renderPrismError(payload.error || 'TermPrism inference failed');
        }
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener('screen_error', (ev) => {
    if (streamGen !== appState.sseGen) return;
    resetSseLivenessTimer(streamGen);
    try {
      const payload = JSON.parse(ev.data);
      if (
        payload.surfaceRef === appState.selectedSurface &&
        (payload.selectionGen === undefined || payload.selectionGen === appState.selectionGen)
      ) {
        appState.consecutiveScreenErrors += 1;
        const errText = payload.error || 'Terminal read failed';
        const isTransientRateLimit = /rate[\s_-]?limit/i.test(errText);
        if (appState.terminalShowingPlaceholder) {
          appState.screenConfirmedFor = null;
          const subEl = els.terminalOutput.querySelector('.term-loading-sub');
          if (subEl) {
            subEl.textContent = isTransientRateLimit
              ? 'Waiting for cmux rate limit… retrying'
              : `Retrying… (${errText})`;
          }
          syncControlLockState();
        } else if (!isTransientRateLimit || appState.consecutiveScreenErrors >= 3) {
          appState.screenConfirmedFor = null;
          showToast(`Read error: ${errText}`);
          syncControlLockState();
        }
      }
    } catch {
      // ignore
    }
  });

  es.onerror = () => {
    if (appState.eventSource !== es || streamGen !== appState.sseGen) return;
    const elapsedMs = Date.now() - connectStartedAt;
    const why = readyReceived
      ? `Stream dropped after ${formatDurationShort(elapsedMs)}`
      : httpOpened
        ? `Closed before ready (${formatDurationShort(elapsedMs)})`
        : `SSE error before open (${formatDurationShort(elapsedMs)})`;
    connTelem.lastReason = why;
    recordConnEvent('error', `${why} · readyState=${es.readyState}`, 'err');
    disconnectStream({ disarm: true });

    // Fast path: on the first transient drop of an already-live stream, reconnect immediately
    // without blocking on a separate /api/health round-trip + backoff sleep. If that immediate
    // retry fails before `ready` (e.g. expired 401/403 session or offline Mac), probeAuth runs.
    if (readyReceived && appState.reconnectAttempt === 0 && navigator.onLine && !document.hidden) {
      appState.reconnectAttempt = 1;
      connectStream({ isRetry: true, reason: `${why} — instant retry` });
      return;
    }

    void probeAuthOnStreamError(why);
  };
}

async function fetchScreenOnce() {
  if (!appState.selectedSurface) return;
  const gen = appState.selectionGen;
  const epoch = appState.bridgeEpoch;
  const targetSurface = appState.selectedSurface;
  const params = new URLSearchParams({ surface: targetSurface, lines: '200', brief: '0' });
  if (appState.selectedWorkspace) params.set('workspace', appState.selectedWorkspace);

  try {
    const screen = await apiFetch(`/api/screen?${params.toString()}`);
    if (
      document.hidden ||
      gen !== appState.selectionGen ||
      targetSurface !== appState.selectedSurface ||
      (epoch && appState.bridgeEpoch && epoch !== appState.bridgeEpoch) ||
      (screen?.epoch && appState.bridgeEpoch && screen.epoch !== appState.bridgeEpoch)
    ) {
      return;
    }
    renderScreen(screen);
    if (appState.renderMode === 'prism') {
      void requestPrismParseForCurrentSurface();
    }
  } catch (err) {
    if (gen !== appState.selectionGen) return;
    showToast(err.message);
  }
}

function openSurface(workspaceRef, surfaceRef) {
  flushTerminalWave();
  saveCurrentDraft();
  appState.selectionGen++;
  appState.consecutiveScreenErrors = 0;
  appState.selectedWorkspace = workspaceRef;
  appState.selectedSurface = surfaceRef;
  appState.screenConfirmedFor = null;
  appState.lastScreenRev = 0;
  appState.lastPrismRev = 0;
  appState.lastPrismSurface = null;
  appState.lastPrismHash = null;
  if (appState.prismParseAbortController) {
    appState.prismParseAbortController.abort();
    appState.prismParseAbortController = null;
  }
  appState.prismBusy = false;
  appState.screenFetchedAt = null;
  appState.pinnedBottom = true;
  appState.lastSurfaceStripSig = '';

  els.deckView.classList.add('hidden');
  els.surfaceView.classList.remove('hidden');
  syncRenderModeUI();

  const cacheKey = getCanonicalSurfaceKey(surfaceRef, workspaceRef);
  const cachedLines = cacheKey ? surfaceScreenCache.get(cacheKey) : null;
  if (cachedLines && cachedLines.length > 0) {
    stopTerminalLoading();
    if (appState.terminalRafId !== null) {
      cancelAnimationFrame(appState.terminalRafId);
      appState.terminalRafId = null;
    }
    appState.terminalLines = cachedLines.slice();
    appState.screenText = cachedLines.join('\n');
    appState.pendingTerminalDirty = false;
    appState.pendingTerminalFullSync = false;
    rebuildAllTerminalDom();
    els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
  } else {
    const ws = getSelectedWorkspaceObj();
    const surf = getSelectedSurfaceObj();
    const label = [ws?.title, surf?.title].filter(Boolean).join(' · ');
    clearDockedTerminalStatusbar();
    showTerminalLoading(label);
  }
  if (appState.renderMode === 'prism') {
    const cachedPrism = cacheKey ? surfacePrismCache.get(cacheKey) : null;
    if (cachedPrism && Array.isArray(cachedPrism.blocks) && cachedPrism.blocks.length > 0) {
      renderPrismBlocks(cachedPrism.blocks, cachedPrism.stats, cacheKey);
    } else {
      renderPrismLoading(`Structuring terminal with ${formatTermPrismModelLabel(appState.termprismStatus?.model)}…`);
      if (cachedLines && cachedLines.length > 0) {
        void requestPrismParseForCurrentSurface();
      }
    }
  }
  restoreDraftForSelectedSurface();
  renderSurfaceHeader();
  syncControlLockState();

  if (appState.eventSource && appState.eventSource.readyState === EventSource.OPEN && appState.sseClientId) {
    void syncStreamSelection();
  } else if (!appState.eventSource) {
    connectStream();
  }
  // If EventSource is currently CONNECTING, the `ready` event will see the new selectionGen and call syncStreamSelection().

  // Clear unread notifications / unseen-done highlight for this workspace when opening
  const ws = getSelectedWorkspaceObj();
  if (ws && ws.justFinished) {
    ws.justFinished = false;
    appState.rosterDirty = true;
  }
  if (ws && ws.unreadCount > 0) {
    void apiFetch('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify({ workspace: workspaceRef }),
    }).catch(() => {});
  }
}

function dismissKeyboard() {
  const active = document.activeElement;
  if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
    active.blur();
  }
}

function closeSurfaceView() {
  flushTerminalWave();
  stopTerminalLoading();
  appState.consecutiveScreenErrors = 0;
  saveCurrentDraft();
  dismissKeyboard();
  appState.selectionGen++;
  appState.selectedWorkspace = null;
  appState.selectedSurface = null;
  appState.screenConfirmedFor = null;
  appState.lastScreenRev = 0;
  appState.lastPrismRev = 0;
  appState.lastPrismSurface = null;
  appState.lastPrismHash = null;
  if (appState.prismParseAbortController) {
    appState.prismParseAbortController.abort();
    appState.prismParseAbortController = null;
  }
  appState.prismBusy = false;
  appState.lastSurfaceStripSig = '';
  clearDockedTerminalStatusbar();

  els.surfaceView.classList.add('hidden');
  els.deckView.classList.remove('hidden');
  syncControlLockState();

  flushRosterIfDirty();

  if (appState.eventSource && appState.eventSource.readyState === EventSource.OPEN && appState.sseClientId) {
    void syncStreamSelection();
  } else if (!appState.eventSource && !document.hidden) {
    connectStream();
  }
}

function setupEdgeSwipeBack() {
  const EDGE_PX = 38;
  let tracking = false;
  let locked = false;
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let lastDx = 0;
  let swipeWidth = 375;
  let animating = false;
  let rafId = null;

  function flushSwipeFrame() {
    rafId = null;
    if (!locked || animating) return;
    const progress = Math.min(1, lastDx / swipeWidth);
    els.surfaceView.style.transform = `translate3d(${lastDx}px, 0, 0)`;
    els.deckView.style.transform = `translate3d(${(-22 * (1 - progress)).toFixed(2)}%, 0, 0)`;
    els.deckView.style.opacity = String((0.78 + 0.22 * progress).toFixed(3));
  }

  function resetViews(hideDeck) {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    els.surfaceView.classList.remove('swipe-active', 'swipe-animating');
    els.surfaceView.style.transform = '';
    els.deckView.classList.remove('swipe-underlay', 'swipe-animating');
    els.deckView.style.transform = '';
    els.deckView.style.opacity = '';
    if (hideDeck) {
      els.deckView.classList.add('hidden');
    }
    animating = false;
  }

  els.surfaceView.addEventListener(
    'touchstart',
    (e) => {
      if (animating || e.touches.length !== 1) return;
      if (els.surfaceView.classList.contains('hidden')) return;
      if (!els.authOverlay.classList.contains('hidden') || !els.newWsOverlay.classList.contains('hidden')) return;
      const touch = e.touches[0];
      if (touch.clientX > EDGE_PX) return;

      tracking = true;
      locked = false;
      startX = touch.clientX;
      startY = touch.clientY;
      startTime = Date.now();
      lastDx = 0;
      swipeWidth = Math.max(1, els.surfaceView.clientWidth || window.innerWidth);
    },
    { passive: true }
  );

  els.surfaceView.addEventListener(
    'touchmove',
    (e) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (!locked) {
        if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
          tracking = false;
          return;
        }
        if (dx > 10 && dx > Math.abs(dy) * 1.3) {
          dismissKeyboard();
          locked = true;
          flushRosterIfDirty();
          els.deckView.classList.remove('hidden');
          els.deckView.classList.add('swipe-underlay');
          els.surfaceView.classList.add('swipe-active');
        } else {
          return;
        }
      }

      e.preventDefault();
      lastDx = Math.max(0, dx);
      if (rafId === null) {
        rafId = requestAnimationFrame(flushSwipeFrame);
      }
    },
    { passive: false }
  );

  function finishSwipe() {
    if (!tracking) return;
    tracking = false;
    if (!locked) return;
    locked = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    const width = swipeWidth;
    const elapsed = Math.max(1, Date.now() - startTime);
    const velocity = lastDx / elapsed;
    const shouldDismiss = lastDx > width * 0.28 || (velocity > 0.45 && lastDx > 36);

    animating = true;
    els.surfaceView.classList.add('swipe-animating');
    els.deckView.classList.add('swipe-animating');

    if (shouldDismiss) {
      els.surfaceView.style.transform = `translate3d(${width}px, 0, 0)`;
      els.deckView.style.transform = 'translate3d(0, 0, 0)';
      els.deckView.style.opacity = '1';
      setTimeout(() => {
        resetViews(false);
        closeSurfaceView();
      }, 210);
    } else {
      els.surfaceView.style.transform = 'translate3d(0, 0, 0)';
      els.deckView.style.transform = 'translate3d(-22%, 0, 0)';
      els.deckView.style.opacity = '0.78';
      setTimeout(() => {
        resetViews(true);
      }, 210);
    }
  }

  function cancelSwipe() {
    if (!tracking && !locked) return;
    tracking = false;
    const wasLocked = locked;
    locked = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (wasLocked) {
      resetViews(true);
    }
  }

  els.surfaceView.addEventListener('touchend', finishSwipe, { passive: true });
  els.surfaceView.addEventListener('touchcancel', cancelSwipe, { passive: true });
}

async function sendTextDirect(text, options = {}) {
  if (!isControlReady()) {
    const lock = getControlLockInfo();
    showToast(lock.toastText || 'Wait for session sync before sending', lock.tone === 'error' || lock.tone === 'warn' ? 'warn' : 'info');
    return false;
  }
  if (!text) return false;

  appState.sendingPrompt = true;
  appState.sendingAction = 'text';
  syncControlLockState();
  try {
    await apiFetch('/api/send', {
      method: 'POST',
      body: JSON.stringify({
        workspace: appState.selectedWorkspace,
        surface: appState.selectedSurface,
        text,
        mode: options.mode || 'paste',
        submit: options.submit !== false,
        force: Boolean(options.force),
      }),
    });
    showToast(options.toast || 'Sent');
    return true;
  } catch (err) {
    showToast(err.message);
    return false;
  } finally {
    appState.sendingPrompt = false;
    appState.sendingAction = null;
    syncControlLockState();
  }
}

async function sendKey(key, force = true) {
  if (!isControlReady()) {
    const lock = getControlLockInfo();
    showToast(lock.toastText || 'Wait for session sync before sending', lock.tone === 'error' || lock.tone === 'warn' ? 'warn' : 'info');
    return;
  }
  appState.sendingPrompt = true;
  appState.sendingAction = `key:${key}`;
  syncControlLockState();
  try {
    await apiFetch('/api/key', {
      method: 'POST',
      body: JSON.stringify({
        workspace: appState.selectedWorkspace,
        surface: appState.selectedSurface,
        key,
        force,
      }),
    });
    showToast(`Sent ${key}`);
  } catch (err) {
    showToast(err.message);
  } finally {
    appState.sendingPrompt = false;
    appState.sendingAction = null;
    syncControlLockState();
  }
}

let resizeRafId = null;
function autoResizeTextarea() {
  syncControlLockState();
  if (resizeRafId !== null) return;
  resizeRafId = requestAnimationFrame(() => {
    resizeRafId = null;
    if (!els.promptInput.value) {
      els.promptInput.style.height = '';
      return;
    }
    els.promptInput.style.height = '26px';
    els.promptInput.style.height = `${Math.max(26, Math.min(els.promptInput.scrollHeight, 104))}px`;
  });
}

async function bootstrap() {
  renderVersionFooter();
  renderPushButton();

  // Handle one-scan QR pairing (?pair=...) and notification deep-links (?workspace=...&surface=...)
  const params = new URLSearchParams(window.location.search);
  const hasCacheBust = params.has('_v');
  const pairCode = params.get('pair');
  const deepWorkspace = params.get('workspace');
  const deepSurface = params.get('surface');
  if (hasCacheBust && !pairCode && !deepWorkspace && !deepSurface) {
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // ignore
    }
  }
  if (deepWorkspace || deepSurface) {
    appState.pendingOpenTarget = {
      workspace: deepWorkspace || null,
      surface: deepSurface || null,
    };
    if (!pairCode) {
      try {
        window.history.replaceState(null, '', window.location.pathname);
      } catch {
        // ignore
      }
    }
  }
  if (pairCode) {
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch {
      // ignore
    }
    try {
      const pairRes = await fetch('/api/auth/pair/redeem', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairCode }),
      });
      const pairData = await pairRes.json().catch(() => ({}));
      if (pairRes.ok) {
        showToast('Paired with your Mac');
      } else if (pairRes.status === 403 && pairData.code === 'forbidden_user') {
        showForbidden(pairData.error);
        return;
      } else {
        showAuthPrompt(pairData.error || 'Pairing code expired. Scan a fresh QR code on your Mac.');
        return;
      }
    } catch {
      showAuthPrompt('Could not redeem pairing code. Check connection and try again.');
      return;
    }
  }

  // Paint cached team roster immediately on warm reopen while live SSE connects in parallel
  const cachedSnap = loadCachedSnapshot();
  if (cachedSnap) {
    renderSnapshot(cachedSnap, { fromCache: true });
    setConnection('idle', 'Syncing');
  }

  if (!document.hidden) {
    connectStream();
  }
}

/* Event Bindings */
els.pushToggleBtn.addEventListener('click', async () => {
  if (appState.pushBusy) return;
  if (!isWebPushAvailable()) {
    showToast(
      isIosBrowser() && !isStandalonePwa()
        ? 'Add Relay to Home Screen first for iOS alerts & badges'
        : 'Push alerts are not supported in this browser'
    );
    return;
  }

  appState.pushBusy = true;
  els.pushToggleBtn.disabled = true;
  els.pushToggleBtn.classList.add('is-loading');
  els.pushToggleBtn.setAttribute('aria-busy', 'true');

  try {
    if (appState.pushActive) {
      const reg = await getSwRegistrationWithTimeout();
      const existing = await reg?.pushManager?.getSubscription();
      const endpoint = existing?.endpoint || appState.pushEndpoint;
      if (existing) {
        await existing.unsubscribe().catch(() => {});
      }
      if (endpoint) {
        await apiFetch('/api/push/unsubscribe', {
          method: 'POST',
          body: JSON.stringify({ endpoint }),
        }).catch(() => {});
      }
      appState.pushActive = false;
      appState.pushEndpoint = null;
      appState.lastSyncedBadge = 0;
      navigator.clearAppBadge?.().catch(() => {});
      renderPushButton();
      showToast('Alerts & badges off');
      return;
    }

    // Request permission directly inside the click gesture (required by iOS Safari)
    const perm =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
    if (perm !== 'granted') {
      showToast('Notifications blocked — enable in Settings → Relay');
      return;
    }

    const cfg = await apiFetch('/api/push/config');
    if (!cfg?.publicKey) {
      throw new Error('Bridge did not return a push key');
    }
    const reg = await getSwRegistrationWithTimeout();
    if (!reg?.pushManager) {
      throw new Error('Service Worker not ready — reopen Relay and try again');
    }

    let sub = await reg.pushManager.getSubscription();
    if (sub) {
      const existingKeyRaw = sub.options?.applicationServerKey;
      const existingKeyB64 = existingKeyRaw
        ? uint8ArrayToBase64Url(new Uint8Array(existingKeyRaw))
        : null;
      if (existingKeyB64 && existingKeyB64 !== cfg.publicKey) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(cfg.publicKey),
      });
    }

    await apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });
    appState.pushActive = true;
    appState.pushEndpoint = sub.endpoint;
    appState.pushSyncedServer = true;
    appState.lastSyncedBadge = null;
    renderPushButton();
    syncAppBadge(appState.snapshot?.badgeCount ?? 0);
    showToast('Alerts & badges on');
  } catch (err) {
    showToast(err?.message || 'Could not update alerts');
  } finally {
    appState.pushBusy = false;
    els.pushToggleBtn.disabled = false;
    els.pushToggleBtn.classList.remove('is-loading');
    els.pushToggleBtn.removeAttribute('aria-busy');
  }
});

els.awakeToggleBtn.addEventListener('click', async () => {
  if (appState.caffeinateBusy) return;
  appState.caffeinateBusy = true;
  els.awakeToggleBtn.disabled = true;
  els.awakeToggleBtn.classList.add('is-loading');
  els.awakeToggleBtn.setAttribute('aria-busy', 'true');
  try {
    const next = !appState.caffeinateActive;
    const res = await apiFetch('/api/caffeinate', {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    renderCaffeinateButton(res);
    showToast(res.active ? 'Keeping Mac awake' : 'Mac sleep restored');
  } catch (err) {
    showToast(err.message);
  } finally {
    appState.caffeinateBusy = false;
    els.awakeToggleBtn.disabled = false;
    els.awakeToggleBtn.classList.remove('is-loading');
    els.awakeToggleBtn.removeAttribute('aria-busy');
  }
});

els.themeToggleBtn.addEventListener('click', () => {
  applyTheme(appState.theme === 'dark' ? 'light' : 'dark');
});

els.teamSearch.addEventListener('input', () => {
  appState.searchQuery = els.teamSearch.value;
  if (appState.snapshot) {
    renderTeamRoster(appState.snapshot);
  }
});

els.refreshBtn.addEventListener('click', async () => {
  if (appState.refreshBusy) return;
  appState.refreshBusy = true;
  els.refreshBtn.disabled = true;
  els.refreshBtn.classList.add('is-spinning');
  els.refreshBtn.setAttribute('aria-busy', 'true');
  try {
    const state = await apiFetch('/api/state');
    appState.lastRenderedRevision = null;
    renderSnapshot(state);
    showToast('Synced');
  } catch (err) {
    showToast(err.message, 'warn');
  } finally {
    appState.refreshBusy = false;
    els.refreshBtn.disabled = false;
    els.refreshBtn.classList.remove('is-spinning');
    els.refreshBtn.removeAttribute('aria-busy');
  }
});

els.markAllReadBtn.addEventListener('click', async () => {
  if (appState.markAllBusy) return;
  appState.markAllBusy = true;
  const prevLabel = els.markAllReadBtn.textContent;
  els.markAllReadBtn.disabled = true;
  els.markAllReadBtn.textContent = 'Clearing…';
  try {
    await apiFetch('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify({ all: true }),
    });
    if (appState.snapshot?.workspaces) {
      for (const w of appState.snapshot.workspaces) {
        w.justFinished = false;
      }
      renderTeamRoster(appState.snapshot);
    }
    showToast('All marked seen');
  } catch (err) {
    showToast(err.message);
  } finally {
    appState.markAllBusy = false;
    els.markAllReadBtn.disabled = false;
    els.markAllReadBtn.textContent = prevLabel;
  }
});

els.logoutBtn.addEventListener('click', async () => {
  if (appState.logoutBusy) return;
  appState.logoutBusy = true;
  els.logoutBtn.disabled = true;
  els.logoutBtn.setAttribute('aria-busy', 'true');
  try {
    const res = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    if (!res.ok && res.status !== 401) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error || `Could not sign out (${res.status})`, 'warn');
      return;
    }
    showAuthPrompt('Signed out.');
  } catch {
    showToast('Could not sign out — check connection and try again.', 'warn');
  } finally {
    appState.logoutBusy = false;
    els.logoutBtn.disabled = false;
    els.logoutBtn.removeAttribute('aria-busy');
  }
});

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (appState.authBusy) return;
  const token = els.authTokenInput.value.trim();
  if (!token) return;
  appState.authBusy = true;
  els.authError.classList.add('hidden');
  if (els.authSubmitBtn) {
    els.authSubmitBtn.disabled = true;
    els.authSubmitBtn.innerHTML = '<span class="inline-spinner" aria-hidden="true"></span><span>Signing in…</span>';
  }
  try {
    await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    els.authTokenInput.value = '';
    els.authOverlay.classList.add('hidden');
    els.logoutBtn.classList.remove('hidden');
    appState.authRequired = true;
    connectStream();
    showToast('Signed in');
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.classList.remove('hidden');
  } finally {
    appState.authBusy = false;
    if (els.authSubmitBtn) {
      els.authSubmitBtn.disabled = false;
      els.authSubmitBtn.textContent = 'Sign in';
    }
  }
});

// New Session Modal & Working Directory Helper
const LAST_CWD_PARENT_KEY = 'cmux_last_cwd_parent';
let cwdSuggestSeq = 0;
let cwdSuggestTimer = null;

function collapsePathForDisplay(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const homeMatch = trimmed.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (homeMatch) {
    return homeMatch[1] ? `~${homeMatch[1]}` : '~';
  }
  return trimmed;
}

function ensureTrailingSlash(dirPath) {
  if (!dirPath) return '~/';
  return dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
}

function getParentDirPrefix(rawPath) {
  const collapsed = collapsePathForDisplay(rawPath);
  if (!collapsed || collapsed === '~' || collapsed === '~/' || collapsed === '/') {
    return collapsed === '/' ? '/' : '~/';
  }
  const withoutTrailing = collapsed.replace(/\/+$/, '');
  const lastSlash = withoutTrailing.lastIndexOf('/');
  if (lastSlash < 0) return '~/';
  if (lastSlash === 0) return '/';
  return `${withoutTrailing.slice(0, lastSlash)}/`;
}

function getKnownCwdBases() {
  const counts = new Map();
  const order = [];
  const addBase = (base, weight = 1) => {
    if (!base) return;
    const norm = ensureTrailingSlash(collapsePathForDisplay(base));
    if (!counts.has(norm)) order.push(norm);
    counts.set(norm, (counts.get(norm) || 0) + weight);
  };

  const saved = localStorage.getItem(LAST_CWD_PARENT_KEY);
  if (saved) addBase(saved, 1000);

  for (const ws of appState.snapshot?.workspaces || []) {
    const cwd = ws?.sidebar?.cwd;
    if (!cwd) continue;
    addBase(getParentDirPrefix(cwd), 1);
  }

  order.sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));
  if (!order.includes('~/')) order.push('~/');
  return order.slice(0, 5);
}

function updateCwdHelperVisibility() {
  if (!els.wsCwdHelper) return;
  const basesVisible = els.wsCwdBases && !els.wsCwdBases.classList.contains('hidden');
  const sugVisible = els.wsCwdSuggestions && !els.wsCwdSuggestions.classList.contains('hidden');
  els.wsCwdHelper.classList.toggle('hidden', !basesVisible && !sugVisible);
}

function renderCwdBases(bases) {
  if (!els.wsCwdBases) return;
  const currentParent = getParentDirPrefix(els.wsCwdInput.value);
  const currentVal = ensureTrailingSlash(collapsePathForDisplay(els.wsCwdInput.value));
  // Show quick-jump base row only when there are multiple distinct roots to switch between
  if (!bases || bases.length <= 1) {
    els.wsCwdBases.replaceChildren();
    els.wsCwdBases.classList.add('hidden');
    updateCwdHelperVisibility();
    return;
  }

  const frag = document.createDocumentFragment();
  for (const base of bases) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cwd-chip cwd-chip-base';
    if (currentVal === base || currentParent === base) {
      btn.classList.add('is-selected');
    }
    btn.textContent = base;
    btn.addEventListener('click', () => {
      els.wsCwdInput.value = base;
      focusCwdAtEnd();
      renderCwdBases(getKnownCwdBases());
      scheduleCwdSuggestions(base, 0);
    });
    frag.appendChild(btn);
  }
  els.wsCwdBases.replaceChildren(frag);
  els.wsCwdBases.classList.remove('hidden');
  updateCwdHelperVisibility();
}

function renderCwdSuggestions(entries) {
  if (!els.wsCwdSuggestions) return;
  if (!entries || entries.length === 0) {
    els.wsCwdSuggestions.replaceChildren();
    els.wsCwdSuggestions.classList.add('hidden');
    updateCwdHelperVisibility();
    return;
  }

  const currentNorm = collapsePathForDisplay(els.wsCwdInput.value).replace(/\/+$/, '');
  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cwd-chip';
    if (entry.path === currentNorm) {
      btn.classList.add('is-selected');
    }
    btn.textContent = entry.name;
    btn.title = entry.path;
    btn.addEventListener('click', () => {
      els.wsCwdInput.value = entry.path;
      if (!els.wsNameInput.value.trim()) {
        els.wsNameInput.placeholder = `e.g. ${entry.name}`;
      }
      // Keep sibling row intact so user can tap a different folder if desired
      for (const child of els.wsCwdSuggestions.children) {
        child.classList.toggle('is-selected', child === btn);
      }
      renderCwdBases(getKnownCwdBases());
    });
    frag.appendChild(btn);
  }
  els.wsCwdSuggestions.replaceChildren(frag);
  els.wsCwdSuggestions.classList.remove('hidden');
  updateCwdHelperVisibility();
}

function focusCwdAtEnd() {
  els.wsCwdInput.focus();
  try {
    const len = els.wsCwdInput.value.length;
    els.wsCwdInput.setSelectionRange(len, len);
  } catch {
    // ignore
  }
}

function scheduleCwdSuggestions(query, delayMs = 110) {
  clearTimeout(cwdSuggestTimer);
  const run = async () => {
    const seq = ++cwdSuggestSeq;
    let loadingTimer = null;
    if (els.wsCwdSuggestions && els.wsCwdSuggestions.children.length === 0) {
      loadingTimer = setTimeout(() => {
        if (seq !== cwdSuggestSeq || els.newWsOverlay.classList.contains('hidden')) return;
        const chip = document.createElement('span');
        chip.className = 'cwd-chip cwd-chip-loading';
        chip.innerHTML = '<span class="inline-spinner" aria-hidden="true"></span><span>Loading folders…</span>';
        els.wsCwdSuggestions.replaceChildren(chip);
        els.wsCwdSuggestions.classList.remove('hidden');
        updateCwdHelperVisibility();
      }, 180);
    }
    try {
      const q = encodeURIComponent(query ?? '');
      const data = await apiFetch(`/api/fs/dirs?q=${q}`);
      clearTimeout(loadingTimer);
      if (seq !== cwdSuggestSeq) return;
      if (els.newWsOverlay.classList.contains('hidden')) return;
      renderCwdSuggestions(data?.entries || []);
    } catch {
      clearTimeout(loadingTimer);
      if (seq !== cwdSuggestSeq) return;
      renderCwdSuggestions([]);
    }
  };
  if (delayMs <= 0) {
    void run();
  } else {
    cwdSuggestTimer = setTimeout(() => void run(), delayMs);
  }
}

function stepUpCwd() {
  const raw = els.wsCwdInput.value.trim();
  const next = getParentDirPrefix(raw);
  els.wsCwdInput.value = next;
  focusCwdAtEnd();
  renderCwdBases(getKnownCwdBases());
  scheduleCwdSuggestions(next, 0);
}

function openNewWsModal() {
  if (!isSessionLive()) {
    const label = appState.connectionText || 'Offline';
    showToast(
      label === 'Offline'
        ? 'Mac is offline — reconnect cmux to start a session'
        : `Not connected (${label}) — wait for Live before launching`,
      'warn'
    );
    if (
      !document.hidden &&
      !appState.eventSource &&
      els.authOverlay.classList.contains('hidden') &&
      els.forbiddenBanner.classList.contains('hidden')
    ) {
      connectStream();
    }
    return;
  }
  els.newWsError.classList.add('hidden');
  els.wsNameInput.placeholder = 'e.g. auth-refactor';
  const bases = getKnownCwdBases();
  const defaultBase = bases[0] || '~/';
  els.wsCwdInput.placeholder = `${defaultBase}project`;
  if (!els.wsCwdInput.value.trim()) {
    els.wsCwdInput.value = defaultBase;
  }
  els.newWsOverlay.classList.remove('hidden');
  renderCwdBases(bases);
  scheduleCwdSuggestions(els.wsCwdInput.value, 0);
  els.wsNameInput.focus();
}

function closeNewWsModal() {
  if (appState.newWsBusy) return;
  clearTimeout(cwdSuggestTimer);
  cwdSuggestSeq += 1;
  els.newWsOverlay.classList.add('hidden');
}

$('new-ws-btn').addEventListener('click', openNewWsModal);
$('close-new-ws').addEventListener('click', closeNewWsModal);
$('cancel-new-ws').addEventListener('click', closeNewWsModal);
els.newWsOverlay.addEventListener('click', (e) => {
  if (e.target === els.newWsOverlay) closeNewWsModal();
});

if (els.wsCwdUpBtn) {
  els.wsCwdUpBtn.addEventListener('click', stepUpCwd);
}

els.wsCwdInput.addEventListener('input', () => {
  renderCwdBases(getKnownCwdBases());
  scheduleCwdSuggestions(els.wsCwdInput.value, 110);
});

els.wsCwdInput.addEventListener('focus', () => {
  const val = els.wsCwdInput.value;
  if (val.endsWith('/')) {
    requestAnimationFrame(() => {
      try {
        els.wsCwdInput.setSelectionRange(val.length, val.length);
      } catch {
        // ignore
      }
    });
  }
});

els.newWsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (appState.newWsBusy) return;
  appState.newWsBusy = true;
  els.newWsError.classList.add('hidden');
  const cancelBtn = $('cancel-new-ws');
  const closeBtn = $('close-new-ws');
  if (els.newWsSubmitBtn) {
    els.newWsSubmitBtn.disabled = true;
    els.newWsSubmitBtn.innerHTML = '<span class="inline-spinner" aria-hidden="true"></span><span>Launching…</span>';
  }
  if (cancelBtn) cancelBtn.disabled = true;
  if (closeBtn) closeBtn.disabled = true;
  try {
    const rawCwd = els.wsCwdInput.value.trim();
    const cleanedCwd =
      rawCwd && rawCwd !== '/' && rawCwd !== '~/'
        ? rawCwd.replace(/\/+$/, '')
        : rawCwd || undefined;
    await apiFetch('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({
        name: els.wsNameInput.value.trim() || undefined,
        cwd: cleanedCwd,
        command: els.wsCmdInput.value.trim() || undefined,
      }),
    });
    if (rawCwd) {
      const rememberedParent = rawCwd.endsWith('/')
        ? ensureTrailingSlash(collapsePathForDisplay(rawCwd))
        : getParentDirPrefix(rawCwd);
      localStorage.setItem(LAST_CWD_PARENT_KEY, rememberedParent);
    }
    els.wsNameInput.value = '';
    els.wsCwdInput.value = '';
    els.wsCmdInput.value = '';
    appState.newWsBusy = false;
    closeNewWsModal();
    showToast('Session launched');
  } catch (err) {
    els.newWsError.textContent = err.message;
    els.newWsError.classList.remove('hidden');
  } finally {
    appState.newWsBusy = false;
    if (els.newWsSubmitBtn) {
      els.newWsSubmitBtn.disabled = false;
      els.newWsSubmitBtn.textContent = 'Launch';
    }
    if (cancelBtn) cancelBtn.disabled = false;
    if (closeBtn) closeBtn.disabled = false;
  }
});

// Detail view controls
$('back-btn').addEventListener('click', closeSurfaceView);
setupEdgeSwipeBack();

// Keep layout tightly pinned to the iOS visualViewport so there is no gap above the keyboard
function setupVisualViewportSync() {
  const vv = window.visualViewport;
  const appEl = els.app;
  if (!vv || !appEl) return;

  let baseViewportHeight = Math.max(window.innerHeight || 0, Math.round(vv.height || 0));
  let wasKbOpen = false;
  let lastHeightPx = '';
  let lastTopPx = '';
  let settleTimers = [];

  const clearSettleTimers = () => {
    for (const id of settleTimers) clearTimeout(id);
    settleTimers = [];
  };

  const sync = () => {
    const vvHeight = Math.round(vv.height || window.innerHeight || 0);
    const vvTop = Math.max(0, Math.round(vv.offsetTop || 0));
    const innerH = Math.round(window.innerHeight || vvHeight);

    const active = document.activeElement;
    const inputFocused = Boolean(
      active &&
        (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable)
    );

    if (!inputFocused && innerH === vvHeight) {
      baseViewportHeight = innerH;
    } else if (vvHeight > baseViewportHeight) {
      baseViewportHeight = vvHeight;
    }

    const kbOpen =
      innerH - vvHeight > 100 || (inputFocused && baseViewportHeight - vvHeight > 100);

    if (kbOpen) {
      const heightPx = `${vvHeight}px`;
      const topPx = `${vvTop}px`;
      if (heightPx !== lastHeightPx) {
        appEl.style.setProperty('--app-height', heightPx);
        lastHeightPx = heightPx;
      }
      if (topPx !== lastTopPx) {
        appEl.style.setProperty('--vv-top', topPx);
        lastTopPx = topPx;
      }
      if (!wasKbOpen) {
        appEl.classList.add('kb-open');
      }
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      if (!els.surfaceView.classList.contains('hidden') && appState.pinnedBottom && els.terminalScroll) {
        els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
      }
    } else if (wasKbOpen || lastHeightPx || lastTopPx) {
      appEl.classList.remove('kb-open');
      appEl.style.removeProperty('--app-height');
      appEl.style.removeProperty('--vv-top');
      lastHeightPx = '';
      lastTopPx = '';
    }

    wasKbOpen = kbOpen;
  };

  const scheduleSettleSync = () => {
    clearSettleTimers();
    sync();
    settleTimers.push(setTimeout(sync, 60));
    settleTimers.push(setTimeout(sync, 260));
    settleTimers.push(setTimeout(sync, 450));
  };

  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  window.addEventListener('resize', sync);
  window.addEventListener('orientationchange', () => {
    baseViewportHeight = 0;
    scheduleSettleSync();
  });
  document.addEventListener('focusin', scheduleSettleSync);
  document.addEventListener('focusout', scheduleSettleSync);
  sync();
}

setupVisualViewportSync();

// Dismiss iOS keyboard smoothly when tapping or scrolling outside the input
function setupKeyboardDismiss() {
  let dragStartY = 0;
  let draggingTerm = false;

  els.terminalScroll.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 1) {
        dragStartY = e.touches[0].clientY;
        draggingTerm = true;
      }
    },
    { passive: true }
  );

  els.terminalScroll.addEventListener(
    'touchmove',
    (e) => {
      if (draggingTerm && e.touches.length === 1 && Math.abs(e.touches[0].clientY - dragStartY) > 12) {
        dismissKeyboard();
        draggingTerm = false;
      }
    },
    { passive: true }
  );

  els.terminalScroll.addEventListener('click', () => {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) {
      dismissKeyboard();
    }
  });

  const detailHeader = els.surfaceView.querySelector('.topbar-detail');
  if (detailHeader) {
    detailHeader.addEventListener('click', (e) => {
      if (!e.target.closest('button')) dismissKeyboard();
    });
  }

  const deckScroll = els.deckView.querySelector('.scroll-body');
  if (deckScroll) {
    deckScroll.addEventListener(
      'touchmove',
      () => {
        if (document.activeElement === els.teamSearch) dismissKeyboard();
      },
      { passive: true }
    );
  }
}

setupKeyboardDismiss();

const MIN_TERM_FONT = 8.5;
const MAX_TERM_FONT = 22;

function setTermFontSize(rawSize, { persist = false, showHud = false } = {}) {
  const clamped = Math.max(MIN_TERM_FONT, Math.min(MAX_TERM_FONT, rawSize));
  const rounded = Math.round(clamped * 2) / 2;
  const changed = rounded !== appState.termFontSize;
  appState.termFontSize = rounded;
  applyTermFontSizeToElement(rounded);
  if (persist) {
    localStorage.setItem('cmux_term_font', String(rounded));
  }
  if (showHud && els.fontHud) {
    const label = Number.isInteger(rounded) ? `${rounded}px` : `${rounded.toFixed(1)}px`;
    els.fontHud.textContent = label;
    els.fontHud.classList.remove('hidden');
    clearTimeout(appState.fontHudTimer);
    appState.fontHudTimer = setTimeout(() => {
      els.fontHud.classList.add('hidden');
    }, 750);
  }
  return changed;
}

function setupTerminalPinchZoom() {
  let pinching = false;
  let startDist = 0;
  let startFont = appState.termFontSize;
  let startScrollRatio = 1;
  let wasPinned = true;
  let pendingScale = null;
  let pinchRafId = null;

  function touchDistance(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  }

  function flushPinchFrame() {
    pinchRafId = null;
    const scale = pendingScale;
    pendingScale = null;
    if (!Number.isFinite(scale) || scale <= 0) return;
    const changed = setTermFontSize(startFont * scale, { persist: false, showHud: true });
    if (!changed) return;
    if (wasPinned) {
      els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
    } else {
      const maxScroll = Math.max(0, els.terminalScroll.scrollHeight - els.terminalScroll.clientHeight);
      els.terminalScroll.scrollTop = Math.round(maxScroll * startScrollRatio);
    }
  }

  els.terminalScroll.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 2) {
        const dist = touchDistance(e.touches);
        if (dist < 10) return;
        pinching = true;
        startDist = dist;
        startFont = appState.termFontSize;
        wasPinned = appState.pinnedBottom;
        const maxScroll = Math.max(1, els.terminalScroll.scrollHeight - els.terminalScroll.clientHeight);
        startScrollRatio = Math.min(1, Math.max(0, els.terminalScroll.scrollTop / maxScroll));
        dismissKeyboard();
      }
    },
    { passive: true }
  );

  els.terminalScroll.addEventListener(
    'touchmove',
    (e) => {
      if (!pinching || e.touches.length !== 2) return;
      e.preventDefault();
      const dist = touchDistance(e.touches);
      if (startDist > 0 && dist > 0) {
        pendingScale = dist / startDist;
        if (pinchRafId === null) {
          pinchRafId = requestAnimationFrame(flushPinchFrame);
        }
      }
    },
    { passive: false }
  );

  function finishPinch(e) {
    if (!pinching) return;
    if (e.touches && e.touches.length >= 2) return;
    pinching = false;
    if (pinchRafId !== null) {
      cancelAnimationFrame(pinchRafId);
      pinchRafId = null;
    }
    if (pendingScale !== null) {
      flushPinchFrame();
    }
    setTermFontSize(appState.termFontSize, { persist: true, showHud: true });
  }

  els.terminalScroll.addEventListener('touchend', finishPinch, { passive: true });
  els.terminalScroll.addEventListener('touchcancel', finishPinch, { passive: true });

  // Prevent Safari WebKit native gesture zoom inside terminal area
  els.terminalScroll.addEventListener('gesturestart', (e) => e.preventDefault());
  els.terminalScroll.addEventListener('gesturechange', (e) => e.preventDefault());

  // Trackpad pinch (ctrl+wheel) support in desktop browsers
  els.terminalScroll.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.5 : -0.5;
      setTermFontSize(appState.termFontSize + delta, { persist: true, showHud: true });
    },
    { passive: false }
  );
}

function setupPullToRefresh({
  scrollEl,
  indicatorEl,
  bottomIndicatorEl = null,
  extraPullEls = [],
  isActive,
  onRefresh,
}) {
  if (!scrollEl || !indicatorEl) return;
  const topLabelEl = indicatorEl.querySelector('.ptr-label');
  const bottomLabelEl = bottomIndicatorEl ? bottomIndicatorEl.querySelector('.ptr-label') : null;
  const MAX_PULL = 86;
  const THRESHOLD = 54;
  const HOLD_HEIGHT = 46;
  const EDGE_GUARD_PX = 38;

  let tracking = false;
  let pulling = false;
  let refreshing = false;
  let fromExtra = false;
  let canPullDown = false;
  let canPullUp = false;
  let pullDir = null; // 'down' | 'up' | null
  let startX = 0;
  let startY = 0;
  let currentPull = 0;
  let pendingPull = null;
  let pullRafId = null;

  function isAtTop() {
    return scrollEl.scrollTop <= 1;
  }

  function isAtBottom() {
    return scrollEl.scrollHeight - (scrollEl.scrollTop + scrollEl.clientHeight) <= 3;
  }

  function getIndicator(dir) {
    return dir === 'up' && bottomIndicatorEl ? bottomIndicatorEl : indicatorEl;
  }

  function getLabelEl(dir) {
    return dir === 'up' && bottomIndicatorEl ? bottomLabelEl : topLabelEl;
  }

  function defaultLabel(dir) {
    return dir === 'up' ? 'Pull up to refresh' : 'Pull to refresh';
  }

  function hideIndicator(el, dir, animate) {
    if (!el) return;
    el.classList.toggle('ptr-settling', animate);
    el.style.transform = dir === 'up' ? 'translate3d(0, 100%, 0)' : 'translate3d(0, -100%, 0)';
    el.style.opacity = '0';
  }

  function setPullVisual(px, animate, dir) {
    currentPull = px;
    scrollEl.classList.toggle('ptr-settling-content', animate);

    if (px <= 0 || !dir) {
      scrollEl.style.transform = '';
      hideIndicator(indicatorEl, 'down', animate);
      hideIndicator(bottomIndicatorEl, 'up', animate);
      if (animate) {
        setTimeout(() => {
          if (!pulling && !refreshing && currentPull <= 0) {
            scrollEl.classList.remove('ptr-pulling');
          }
        }, 260);
      } else {
        scrollEl.classList.remove('ptr-pulling');
      }
      return;
    }

    scrollEl.classList.add('ptr-pulling');
    const activeEl = getIndicator(dir);
    const otherEl = dir === 'up' ? indicatorEl : bottomIndicatorEl;
    const otherDir = dir === 'up' ? 'down' : 'up';
    hideIndicator(otherEl, otherDir, false);

    activeEl.classList.toggle('ptr-settling', animate);
    const progress = Math.min(1, px / THRESHOLD);
    const opacity = String(Math.min(1, progress * 1.15).toFixed(3));

    if (dir === 'up') {
      scrollEl.style.transform = `translate3d(0, ${(-px).toFixed(1)}px, 0)`;
      const yOffset = Math.max(0, HOLD_HEIGHT - px);
      activeEl.style.transform = `translate3d(0, ${yOffset.toFixed(1)}px, 0)`;
      activeEl.style.opacity = opacity;
    } else {
      scrollEl.style.transform = `translate3d(0, ${px.toFixed(1)}px, 0)`;
      const yOffset = Math.min(0, px - HOLD_HEIGHT);
      activeEl.style.transform = `translate3d(0, ${yOffset.toFixed(1)}px, 0)`;
      activeEl.style.opacity = opacity;
    }
  }

  function flushPullFrame() {
    pullRafId = null;
    if (!pulling || pendingPull === null || !pullDir) return;
    const damped = pendingPull;
    pendingPull = null;
    setPullVisual(damped, false, pullDir);
    const activeEl = getIndicator(pullDir);
    const labelEl = getLabelEl(pullDir);
    const ready = damped >= THRESHOLD;
    activeEl.classList.toggle('ptr-ready', ready);
    if (labelEl) {
      labelEl.textContent = ready ? 'Release to refresh' : defaultLabel(pullDir);
    }
  }

  function resetPull() {
    if (pullRafId !== null) {
      cancelAnimationFrame(pullRafId);
      pullRafId = null;
    }
    pendingPull = null;
    tracking = false;
    pulling = false;
    fromExtra = false;
    canPullDown = false;
    canPullUp = false;
    pullDir = null;
    indicatorEl.classList.remove('ptr-ready', 'ptr-refreshing');
    if (topLabelEl) topLabelEl.textContent = defaultLabel('down');
    if (bottomIndicatorEl) {
      bottomIndicatorEl.classList.remove('ptr-ready', 'ptr-refreshing');
      if (bottomLabelEl) bottomLabelEl.textContent = defaultLabel('up');
    }
    setPullVisual(0, true, null);
  }

  function handleTouchStart(e, isExtraEl) {
    if (refreshing || e.touches.length !== 1) {
      if (pulling && !refreshing) resetPull();
      return;
    }
    if (isActive && !isActive()) return;
    if (!els.authOverlay.classList.contains('hidden') || !els.newWsOverlay.classList.contains('hidden')) return;

    const touch = e.touches[0];
    // Yield left edge on surface view to swipe-back gesture
    if (!els.surfaceView.classList.contains('hidden') && touch.clientX <= EDGE_GUARD_PX) return;

    const allowDown = isExtraEl || isAtTop();
    const allowUp = Boolean(bottomIndicatorEl) && !isExtraEl && isAtBottom();
    if (!allowDown && !allowUp) return;

    tracking = true;
    pulling = false;
    fromExtra = isExtraEl;
    canPullDown = allowDown;
    canPullUp = allowUp;
    pullDir = null;
    startX = touch.clientX;
    startY = touch.clientY;
  }

  function handleTouchMove(e) {
    if (!tracking || refreshing) return;
    if (e.touches.length !== 1) {
      resetPull();
      return;
    }

    const touch = e.touches[0];
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;

    if (!pulling) {
      if (Math.abs(dx) > 10 && Math.abs(dx) >= Math.abs(dy)) {
        tracking = false;
        return;
      }
      if (dy > 8 && dy > Math.abs(dx) * 1.35) {
        if (canPullDown && (fromExtra || isAtTop())) {
          pulling = true;
          pullDir = 'down';
          dismissKeyboard();
        } else {
          tracking = false;
          return;
        }
      } else if (dy < -8 && Math.abs(dy) > Math.abs(dx) * 1.35) {
        if (canPullUp && isAtBottom()) {
          pulling = true;
          pullDir = 'up';
          dismissKeyboard();
        } else {
          tracking = false;
          return;
        }
      } else {
        return;
      }
    }

    e.preventDefault();
    const rawDist = pullDir === 'up' ? -dy : dy;
    pendingPull = MAX_PULL * (1 - Math.exp(-Math.max(0, rawDist - 8) / 120));
    currentPull = pendingPull;
    if (pullRafId === null) {
      pullRafId = requestAnimationFrame(flushPullFrame);
    }
  }

  async function handleTouchEnd() {
    if (!tracking) return;
    tracking = false;
    if (!pulling) return;
    if (pullRafId !== null) {
      cancelAnimationFrame(pullRafId);
      pullRafId = null;
    }
    const activeDir = pullDir || 'down';
    pulling = false;
    fromExtra = false;
    canPullDown = false;
    canPullUp = false;
    pullDir = null;
    pendingPull = null;

    if (currentPull >= THRESHOLD && !refreshing) {
      refreshing = true;
      const activeEl = getIndicator(activeDir);
      const labelEl = getLabelEl(activeDir);
      activeEl.classList.remove('ptr-ready');
      activeEl.classList.add('ptr-refreshing');
      if (labelEl) labelEl.textContent = 'Refreshing…';
      setPullVisual(HOLD_HEIGHT, true, activeDir);

      const minHold = new Promise((r) => setTimeout(r, 120));
      try {
        await Promise.all([Promise.resolve(onRefresh()), minHold]);
      } finally {
        refreshing = false;
        activeEl.classList.remove('ptr-refreshing', 'ptr-ready');
        if (labelEl) labelEl.textContent = defaultLabel(activeDir);
        setPullVisual(0, true, null);
      }
    } else {
      resetPull();
    }
  }

  const targets = [
    { el: scrollEl, extra: false },
    ...extraPullEls.filter(Boolean).map((el) => ({ el, extra: true })),
  ];

  for (const { el, extra } of targets) {
    el.addEventListener('touchstart', (e) => handleTouchStart(e, extra), { passive: true });
    el.addEventListener('touchmove', handleTouchMove, { passive: false });
    el.addEventListener('touchend', () => void handleTouchEnd(), { passive: true });
    el.addEventListener(
      'touchcancel',
      () => {
        if (!refreshing) resetPull();
      },
      { passive: true }
    );
  }
}

setupTerminalPinchZoom();

setupPullToRefresh({
  scrollEl: els.terminalScroll,
  indicatorEl: els.terminalPtr,
  bottomIndicatorEl: els.terminalPtrBottom,
  extraPullEls: [
    els.surfaceView.querySelector('.topbar-detail'),
    els.surfaceStrip,
    els.surfaceView.querySelector('.raw-keys-strip'),
  ],
  isActive: () => !els.surfaceView.classList.contains('hidden'),
  onRefresh: async () => {
    await Promise.all([
      fetchScreenOnce(),
      apiFetch('/api/state')
        .then((state) => {
          appState.lastRenderedRevision = null;
          renderSnapshot(state);
        })
        .catch(() => {}),
    ]);
  },
});

setupPullToRefresh({
  scrollEl: els.deckScroll,
  indicatorEl: els.deckPtr,
  isActive: () => !els.deckView.classList.contains('hidden'),
  onRefresh: async () => {
    try {
      const state = await apiFetch('/api/state');
      appState.lastRenderedRevision = null;
      renderSnapshot(state);
    } catch (err) {
      showToast(err.message);
    }
  },
});

let scrollRafId = null;
els.terminalScroll.addEventListener(
  'scroll',
  () => {
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      const { scrollTop, scrollHeight, clientHeight } = els.terminalScroll;
      const nearBottom = scrollHeight - (scrollTop + clientHeight) < 40;
      if (nearBottom !== appState.pinnedBottom) {
        appState.pinnedBottom = nearBottom;
        els.jumpBottomBtn.classList.toggle('hidden', nearBottom);
      }
    });
  },
  { passive: true }
);

els.jumpBottomBtn.addEventListener('click', () => {
  appState.pinnedBottom = true;
  els.terminalScroll.scrollTop = els.terminalScroll.scrollHeight;
  els.jumpBottomBtn.classList.add('hidden');
});

for (const btn of keyButtons) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.key;
    if (key) void sendKey(key, true);
  });
}

function handleLockedControlTap() {
  const lock = getControlLockInfo();
  if (!lock.locked) return;
  showToast(
    lock.toastText || 'Controls temporarily paused while syncing',
    lock.tone === 'error' || lock.tone === 'warn' ? 'warn' : 'info'
  );
  if (
    !document.hidden &&
    !appState.eventSource &&
    els.authOverlay.classList.contains('hidden') &&
    els.forbiddenBanner.classList.contains('hidden')
  ) {
    connectStream();
  }
}

if (els.rawKeysStrip) {
  els.rawKeysStrip.addEventListener('click', (e) => {
    if (els.rawKeysStrip.classList.contains('is-locked')) {
      e.preventDefault();
      handleLockedControlTap();
    }
  });
}

if (els.renderModeToggle) {
  els.renderModeToggle.addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-seg-btn');
    if (!btn || !btn.dataset.mode) return;
    void setRenderMode(btn.dataset.mode);
  });
}
syncRenderModeUI();

els.composerForm.addEventListener('click', (e) => {
  if (els.composerForm.classList.contains('is-locked') || appState.sendingPrompt) {
    if (!e.target.closest('button:not(:disabled)')) {
      handleLockedControlTap();
    }
  }
});

els.promptInput.addEventListener('input', () => {
  saveCurrentDraft();
  autoResizeTextarea();
});
els.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.composerForm.requestSubmit();
  }
});

els.composerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = els.promptInput.value.trim();
  if (!text) return;
  const submittedSurfaceKey = getCanonicalSurfaceKey(
    appState.selectedSurface,
    appState.selectedWorkspace
  );
  const ok = await sendTextDirect(text, {
    mode: 'paste',
    submit: true,
    force: false,
    toast: 'Sent',
  });
  // Preserve draft on failure/timeout/504; only clear the submitted surface's draft once confirmed
  if (ok) {
    if (submittedSurfaceKey) {
      appState.draftsBySurface.delete(submittedSurfaceKey);
    }
    const currentSurfaceKey = getCanonicalSurfaceKey(
      appState.selectedSurface,
      appState.selectedWorkspace
    );
    if (currentSurfaceKey === submittedSurfaceKey) {
      els.promptInput.value = '';
      autoResizeTextarea();
    }
  }
});

// Connection diagnostics modal bindings
if (els.connPill) {
  els.connPill.addEventListener('click', () => openConnDiagModal());
}
if (els.detailConnPill) {
  els.detailConnPill.addEventListener('click', () => openConnDiagModal());
}
if (els.closeConnDiag) {
  els.closeConnDiag.addEventListener('click', () => closeConnDiagModal());
}
if (els.connDiagOverlay) {
  els.connDiagOverlay.addEventListener('click', (e) => {
    if (e.target === els.connDiagOverlay) closeConnDiagModal();
  });
}
if (els.connDiagRetryBtn) {
  els.connDiagRetryBtn.addEventListener('click', () => {
    if (els.authOverlay.classList.contains('hidden') && els.forbiddenBanner.classList.contains('hidden')) {
      recordConnEvent('manual', 'Manual retry triggered');
      connectStream({ isRetry: false, reason: 'manual retry' });
    }
  });
}
if (els.connDiagProbeBtn) {
  els.connDiagProbeBtn.addEventListener('click', () => {
    void runManualHealthProbe();
  });
}
if (els.connDiagCopyBtn) {
  els.connDiagCopyBtn.addEventListener('click', () => {
    void copyConnDiagLog();
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isConnDiagOpen()) {
    closeConnDiagModal();
  }
});

function clearVisibilityGraceTimer() {
  if (appState.visibilityHideTimer) {
    clearTimeout(appState.visibilityHideTimer);
    appState.visibilityHideTimer = null;
  }
}

async function verifyQuickResumeLiveness(expectedGen) {
  if (
    expectedGen !== appState.sseGen ||
    document.hidden ||
    !appState.eventSource ||
    appState.eventSource.readyState !== EventSource.OPEN ||
    !appState.sseClientId
  ) {
    return;
  }
  const pingBaseline = connTelem.lastPingAt || 0;
  try {
    const res = await apiFetch('/api/events/select', {
      method: 'POST',
      body: JSON.stringify({
        clientId: appState.sseClientId,
        ping: true,
      }),
    });
    if (expectedGen !== appState.sseGen || document.hidden) return;
    if (!res?.pinged) return;
    if ((connTelem.lastPingAt || 0) > pingBaseline) return;
    if (appState.quickResumeTimer) {
      clearTimeout(appState.quickResumeTimer);
    }
    appState.quickResumeTimer = setTimeout(() => {
      appState.quickResumeTimer = null;
      if (expectedGen !== appState.sseGen || document.hidden) return;
      if ((connTelem.lastPingAt || 0) > pingBaseline) return;
      recordConnEvent('stale', 'Quick-resume ping missed — reconnecting', 'warn');
      connectStream({ isRetry: true, reason: 'resume ping timeout' });
    }, QUICK_RESUME_LIVENESS_MS);
  } catch {
    if (expectedGen !== appState.sseGen || document.hidden) return;
    connectStream({ isRetry: true, reason: 'resume ping failed' });
  }
}

// Single visibility-aware SSE owner: use a short grace timer so brief iOS peeks
// (Notification Center, Control Center, screenshots) don't tear down a healthy stream,
// while longer backgrounding still disconnects cleanly and quick returns verify liveness.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || document.visibilityState !== 'visible') {
    if (!appState.hiddenSinceAt) {
      appState.hiddenSinceAt = Date.now();
    }
    clearVisibilityGraceTimer();
    appState.visibilityHideTimer = setTimeout(() => {
      appState.visibilityHideTimer = null;
      if (!document.hidden && document.visibilityState === 'visible') return;
      recordConnEvent('pause', 'Tab backgrounded — closing stream');
      disconnectStream({ disarm: true });
      if (els.authOverlay.classList.contains('hidden') && els.forbiddenBanner.classList.contains('hidden')) {
        setConnPhase('paused');
        setConnection('idle', 'Paused');
      }
    }, VISIBILITY_DISCONNECT_GRACE_MS);
    return;
  }

  clearVisibilityGraceTimer();
  const hiddenMs = appState.hiddenSinceAt ? Date.now() - appState.hiddenSinceAt : 0;
  appState.hiddenSinceAt = null;

  if (
    !els.authOverlay.classList.contains('hidden') ||
    !els.forbiddenBanner.classList.contains('hidden')
  ) {
    return;
  }

  if (!appState.eventSource || appState.eventSource.readyState === EventSource.CLOSED) {
    connectStream({ reason: 'app resumed' });
    return;
  }

  if (hiddenMs >= 400 && appState.eventSource.readyState === EventSource.OPEN && appState.sseClientId) {
    void verifyQuickResumeLiveness(appState.sseGen);
  }
});

window.addEventListener('online', () => {
  recordConnEvent('net', 'Network online event', 'ok');
  if (
    !document.hidden &&
    els.authOverlay.classList.contains('hidden') &&
    els.forbiddenBanner.classList.contains('hidden') &&
    !isSessionLive()
  ) {
    connectStream({ reason: 'network online' });
  }
});

window.addEventListener('offline', () => {
  recordConnEvent('net', 'Network offline event', 'err');
  disconnectStream({ disarm: true });
  setConnPhase('offline', { reason: 'Device offline' });
});

window.addEventListener('pagehide', () => {
  clearVisibilityGraceTimer();
  disconnectStream({ disarm: true });
  syncConnTelemTicker();
});

window.addEventListener('pageshow', (e) => {
  if (
    e.persisted &&
    !document.hidden &&
    els.authOverlay.classList.contains('hidden') &&
    els.forbiddenBanner.classList.contains('hidden') &&
    !appState.eventSource
  ) {
    connectStream({ reason: 'pageshow restore' });
  }
});

if (els.prismOutput) {
  els.prismOutput.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    const sel = window.getSelection();
    if (sel && sel.toString().trim().length > 0) return;
    const row = e.target.closest('.tp-tool-row[data-tool-key]');
    if (!row) return;
    const key = row.getAttribute('data-tool-key');
    const expanded = row.classList.toggle('is-expanded');
    if (key) {
      if (expanded) prismToolExpandState.add(key);
      else prismToolExpandState.delete(key);
    }
  });
}

if (els.deckVersion) {
  els.deckVersion.addEventListener('click', () => {
    if (els.deckVersion.classList.contains('is-updatable')) {
      showToast('Updating Relay UI…');
      void reloadFreshApp();
    }
  });
}

void bootstrap();
