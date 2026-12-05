const $ = (id) => document.getElementById(id);

const UI_VERSION = 'v28';
const VALID_THEMES = ['light', 'dark'];
const THEME_COLORS = {
  light: '#f5f7fb',
  dark: '#0b0f17',
};

const HIGHLIGHT_CACHE_MAX = 1500;
const highlightLineCache = new Map();
const SURFACE_SCREEN_CACHE_MAX = 24;
const surfaceScreenCache = new Map();
const SNAPSHOT_CACHE_KEY = 'cmux_last_snapshot_v1';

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
  eventSource: null,
  reconnectTimer: null,
  healthProbeInFlight: false,
  toastTimer: null,
  resyncInFlight: false,
  connectionStatus: 'idle',
  connectionText: 'Connecting',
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

  terminalPtr: $('terminal-ptr'),
  terminalPtrBottom: $('terminal-ptr-bottom'),
  fontHud: $('font-hud'),
  terminalScroll: $('terminal-scroll'),
  terminalOutput: $('terminal-output'),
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
  if (els.terminalOutput) {
    els.terminalOutput.style.setProperty('--term-font-size', `${sizePx}px`);
  }
}

applyTheme(appState.theme);
applyTermFontSizeToElement(appState.termFontSize);

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloading) return;
    swReloading = true;
    window.location.reload();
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
  navigator.serviceWorker.register('/sw.js').catch(() => {});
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
  if (status === 'warn') return true; // Reconnecting, Stale
  return text === 'Connecting' || text === 'Syncing' || text === 'Reconnecting';
}

function setConnection(status, text) {
  appState.connectionStatus = status;
  appState.connectionText = text;
  const breathing = isConnectionBreathing(status, text);
  const warnTone = status === 'warn';
  const dot = els.connPill.querySelector('.dot');
  if (dot) dot.className = `dot dot-${status}`;
  els.connText.textContent = text;
  els.connPill.classList.toggle('is-connecting', breathing);
  els.connPill.classList.toggle('is-connecting-warn', breathing && warnTone);
  if (els.deckView) {
    els.deckView.classList.toggle('deck-offline', !isSessionLive());
    els.deckView.classList.toggle('deck-connecting', breathing);
    els.deckView.classList.toggle('deck-connecting-warn', breathing && warnTone);
  }
  if (!appState.snapshot && els.deckLoading && els.deckLoadingText) {
    if (status === 'error') {
      els.deckLoadingText.textContent =
        text === 'Forbidden'
          ? 'Access denied by Tailscale allowlist'
          : 'Mac offline — retrying connection…';
    } else if (text === 'Locked') {
      els.deckLoadingText.textContent = 'Sign in to connect to your Mac…';
    } else if (text === 'Reconnecting') {
      els.deckLoadingText.textContent = 'Reconnecting to your Mac…';
    } else {
      els.deckLoadingText.textContent = 'Connecting to your Mac…';
    }
  }
  if (appState.selectedSurface) {
    syncControlLockState();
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
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => {})));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('cmux-remote-')).map((k) => caches.delete(k))
      );
    }
  } catch {
    // best-effort cache clear
  }
  window.location.reload();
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
    if (appState.connectionStatus === 'error') {
      return {
        locked: true,
        sending: false,
        tone: 'error',
        spinner: false,
        dotClass: 'dot-error',
        shortLabel: label,
        detailText: 'Mac offline — controls paused',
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
        detailText: 'Connection stale — waiting for Live sync…',
        toastText: 'Connection is stale — waiting for Live sync',
      };
    }
    return {
      locked: true,
      sending: false,
      tone: 'info',
      spinner: label !== 'Locked',
      dotClass: 'dot-idle',
      shortLabel: label,
      detailText: label === 'Locked' ? 'Session locked — sign in to continue' : 'Reconnecting to Mac…',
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
    els.telemSync.textContent = `Synced ${formatClock(appState.lastSyncAt)}`;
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
  const primary = pickPrimarySurface(ws);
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

  const right = document.createElement('div');
  right.className = 'card-meta-right mono';
  const refBits = [];
  if (primary?.title) refBits.push(primary.title);
  if (rel) refBits.push(rel);
  right.textContent = refBits.join(' · ');

  top.append(idWrap, right);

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
  const primary = pickPrimarySurface(ws);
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
    primary?.title || '',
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
          tag.textContent = role === 'server' ? 'srv' : 'dir';
          btn.append(tag);
        }

        const label = document.createElement('span');
        label.textContent = s.title || s.ref;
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
    setConnection('ok', 'Live');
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

  // Safety retry if initial SSE screen push was dropped or delayed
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
    if (
      appState.eventSource &&
      appState.eventSource.readyState === EventSource.OPEN &&
      appState.sseClientId
    ) {
      void syncStreamSelection();
    } else {
      void fetchScreenOnce();
    }
  }, 3200);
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

function renderScreen(screen) {
  if (!screen || screen.surfaceRef !== appState.selectedSurface) return;
  if (
    typeof screen.selectionGen === 'number' &&
    screen.selectionGen !== appState.selectionGen
  ) {
    return;
  }
  handleBridgeEpoch(screen.epoch);
  if (typeof screen.rev === 'number' && screen.rev < appState.lastScreenRev) return;
  if (typeof screen.rev === 'number') appState.lastScreenRev = screen.rev;

  const confirmKey = getCanonicalSurfaceKey(screen.surfaceRef, appState.selectedWorkspace);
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

function disconnectStream({ disarm = true } = {}) {
  appState.sseGen++;
  if (appState.reconnectTimer) {
    clearTimeout(appState.reconnectTimer);
    appState.reconnectTimer = null;
  }
  if (appState.selectAbortController) {
    appState.selectAbortController.abort();
    appState.selectAbortController = null;
  }
  if (appState.eventSource) {
    appState.eventSource.close();
    appState.eventSource = null;
  }
  appState.sseClientId = null;
  if (disarm) {
    appState.screenConfirmedFor = null;
    syncControlLockState();
  }
}

async function probeAuthOnStreamError() {
  if (appState.healthProbeInFlight || document.hidden) return;
  appState.healthProbeInFlight = true;
  try {
    const res = await fetch('/api/health', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (res.ok || data.bridgeVersion || data.bridgeEpoch) {
      updateBridgeVersion(data.bridgeVersion);
    }
    if (res.status === 403 || data.authCode === 'forbidden_user') {
      showForbidden(data.error);
      return;
    }
    if (data.authRequired && !data.authenticated) {
      showAuthPrompt(data.authCode === 'session_expired' ? 'Session expired. Sign in again.' : '');
      return;
    }
  } catch {
    // network error — reconnect below
  } finally {
    appState.healthProbeInFlight = false;
  }

  if (document.hidden || !els.authOverlay.classList.contains('hidden') || !els.forbiddenBanner.classList.contains('hidden')) {
    return;
  }

  setConnection('warn', 'Reconnecting');
  if (!appState.reconnectTimer) {
    appState.reconnectTimer = setTimeout(() => {
      appState.reconnectTimer = null;
      if (!document.hidden && els.authOverlay.classList.contains('hidden') && els.forbiddenBanner.classList.contains('hidden')) {
        connectStream();
      }
    }, 2000);
  }
}

async function syncStreamSelection() {
  if (!appState.eventSource || appState.eventSource.readyState !== EventSource.OPEN || !appState.sseClientId) {
    if (!appState.eventSource && !document.hidden) {
      connectStream();
    }
    return;
  }

  if (appState.selectAbortController) {
    appState.selectAbortController.abort();
  }
  const ac = new AbortController();
  appState.selectAbortController = ac;
  const targetGen = appState.selectionGen;

  try {
    const res = await apiFetch('/api/events/select', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({
        clientId: appState.sseClientId,
        workspace: appState.selectedWorkspace,
        surface: appState.selectedSurface,
        lines: 200,
        selectionGen: targetGen,
      }),
    });
    if (res?.bridgeEpoch) {
      handleBridgeEpoch(res.bridgeEpoch);
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (targetGen !== appState.selectionGen) return;
    // Active SSE stream disappeared (e.g. bridge restarted) — reconnect cleanly
    connectStream();
  } finally {
    if (appState.selectAbortController === ac) {
      appState.selectAbortController = null;
    }
  }
}

function connectStream() {
  if (document.hidden) return;
  disconnectStream({ disarm: true });
  appState.lastScreenRev = 0;

  const params = new URLSearchParams({
    brief: '0',
    delta: '1',
    events: '0',
    selectionGen: String(appState.selectionGen),
  });
  if (appState.selectedWorkspace) params.set('workspace', appState.selectedWorkspace);
  if (appState.selectedSurface) {
    params.set('surface', appState.selectedSurface);
    params.set('lines', '200');
  }
  const url = `/api/events?${params.toString()}`;
  const streamGen = appState.sseGen;

  setConnection('idle', 'Connecting');
  const es = new EventSource(url);
  appState.eventSource = es;

  es.addEventListener('ready', (ev) => {
    if (streamGen !== appState.sseGen) return;
    try {
      const payload = JSON.parse(ev.data);
      appState.sseClientId = payload.clientId || null;
      handleBridgeEpoch(payload.bridgeEpoch);
      updateBridgeVersion(payload.bridgeVersion);
      if (typeof payload.authRequired === 'boolean') {
        appState.authRequired = payload.authRequired;
        els.logoutBtn.classList.toggle('hidden', !appState.authRequired);
      }
      if (payload.caffeinate) {
        renderCaffeinateButton(payload.caffeinate);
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

  es.addEventListener('state', (ev) => {
    if (streamGen !== appState.sseGen) return;
    try {
      renderSnapshot(JSON.parse(ev.data));
    } catch {
      // ignore malformed frame
    }
  });

  es.addEventListener('screen', (ev) => {
    if (streamGen !== appState.sseGen) return;
    try {
      renderScreen(JSON.parse(ev.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener('screen_delta', (ev) => {
    if (streamGen !== appState.sseGen) return;
    try {
      renderScreenDelta(JSON.parse(ev.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener('screen_error', (ev) => {
    if (streamGen !== appState.sseGen) return;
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
    disconnectStream({ disarm: true });
    void probeAuthOnStreamError();
  };
}

async function fetchScreenOnce() {
  if (!appState.selectedSurface) return;
  const gen = appState.selectionGen;
  const streamGen = appState.sseGen;
  const epoch = appState.bridgeEpoch;
  const targetSurface = appState.selectedSurface;
  const params = new URLSearchParams({ surface: targetSurface, lines: '200', brief: '0' });
  if (appState.selectedWorkspace) params.set('workspace', appState.selectedWorkspace);

  try {
    const screen = await apiFetch(`/api/screen?${params.toString()}`);
    if (
      document.hidden ||
      gen !== appState.selectionGen ||
      streamGen !== appState.sseGen ||
      targetSurface !== appState.selectedSurface ||
      !appState.eventSource ||
      appState.eventSource.readyState !== EventSource.OPEN ||
      (epoch && appState.bridgeEpoch && epoch !== appState.bridgeEpoch) ||
      (screen?.epoch && appState.bridgeEpoch && screen.epoch !== appState.bridgeEpoch)
    ) {
      return;
    }
    renderScreen(screen);
  } catch (err) {
    if (gen !== appState.selectionGen || streamGen !== appState.sseGen) return;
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
  appState.screenFetchedAt = null;
  appState.pinnedBottom = true;
  appState.lastSurfaceStripSig = '';

  els.deckView.classList.add('hidden');
  els.surfaceView.classList.remove('hidden');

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
  const pairCode = params.get('pair');
  const deepWorkspace = params.get('workspace');
  const deepSurface = params.get('surface');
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
    showToast(res.active ? 'Caffeinate on' : 'Caffeinate off');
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

// Single visibility-aware SSE owner: disconnect and disarm immediately when hidden/pagehide
document.addEventListener('visibilitychange', () => {
  if (document.hidden || document.visibilityState !== 'visible') {
    disconnectStream({ disarm: true });
    if (els.authOverlay.classList.contains('hidden') && els.forbiddenBanner.classList.contains('hidden')) {
      setConnection('idle', 'Paused');
    }
    return;
  }

  if (
    els.authOverlay.classList.contains('hidden') &&
    els.forbiddenBanner.classList.contains('hidden') &&
    !appState.eventSource
  ) {
    connectStream();
  }
});

window.addEventListener('pagehide', () => {
  disconnectStream({ disarm: true });
});

window.addEventListener('pageshow', (e) => {
  if (
    e.persisted &&
    !document.hidden &&
    els.authOverlay.classList.contains('hidden') &&
    els.forbiddenBanner.classList.contains('hidden') &&
    !appState.eventSource
  ) {
    connectStream();
  }
});

if (els.deckVersion) {
  els.deckVersion.addEventListener('click', () => {
    if (els.deckVersion.classList.contains('is-updatable')) {
      showToast('Updating Relay UI…');
      void reloadFreshApp();
    }
  });
}

void bootstrap();
