const $ = (id) => document.getElementById(id);

const VALID_THEMES = ['light', 'dark'];
const THEME_COLORS = {
  light: '#f5f7fb',
  dark: '#0b0f17',
};

const HIGHLIGHT_CACHE_MAX = 1500;
const highlightLineCache = new Map();
const SURFACE_SCREEN_CACHE_MAX = 24;
const surfaceScreenCache = new Map();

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
  bridgeEpoch: null,
  selectAbortController: null,
  screenConfirmedFor: null,
  lastScreenRev: 0,
  caffeinateSupported: false,
  caffeinateActive: false,
  caffeinateBusy: false,
  sendingPrompt: false,
  screenText: '',
  terminalLines: [],
  renderedTerminalLines: [],
  terminalLineMeta: [],
  terminalShowingPlaceholder: false,
  pendingTerminalDirty: false,
  pendingTerminalFullSync: false,
  terminalRafId: null,
  loadingQuipTimer: null,
  loadingSpinnerTimer: null,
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
};

const els = {
  authOverlay: $('auth-overlay'),
  authForm: $('auth-form'),
  authTokenInput: $('auth-token-input'),
  authError: $('auth-error'),
  newWsOverlay: $('new-ws-overlay'),
  newWsForm: $('new-ws-form'),
  wsNameInput: $('ws-name-input'),
  wsCwdInput: $('ws-cwd-input'),
  wsCmdInput: $('ws-cmd-input'),
  newWsError: $('new-ws-error'),

  deckView: $('deck-view'),
  deckScroll: $('deck-scroll'),
  deckPtr: $('deck-ptr'),
  surfaceView: $('surface-view'),
  awakeToggleBtn: $('awake-toggle-btn'),
  themeToggleBtn: $('theme-toggle-btn'),
  themeIcon: $('theme-icon'),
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
  surfaceStrip: $('surface-strip'),
  surfaceWarningBanner: $('surface-warning-banner'),

  terminalPtr: $('terminal-ptr'),
  terminalPtrBottom: $('terminal-ptr-bottom'),
  fontHud: $('font-hud'),
  terminalScroll: $('terminal-scroll'),
  terminalOutput: $('terminal-output'),
  jumpBottomBtn: $('jump-bottom-btn'),

  composerForm: $('composer-form'),
  promptInput: $('prompt-input'),
  sendBtn: $('send-btn'),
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
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, 2500);
}

function setConnection(status, text) {
  const dot = els.connPill.querySelector('.dot');
  if (dot) dot.className = `dot dot-${status}`;
  els.connText.textContent = text;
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

function showForbidden(reason) {
  stopTerminalLoading();
  surfaceScreenCache.clear();
  disconnectStream({ disarm: true });
  els.authOverlay.classList.add('hidden');
  els.forbiddenBanner.innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = 'Access denied';
  const msg = document.createElement('div');
  msg.textContent = reason || 'Your Tailscale account is not in ALLOWED_TAILSCALE_USERS.';
  els.forbiddenBanner.append(strong, msg);
  els.forbiddenBanner.classList.remove('hidden');
  setConnection('error', 'Forbidden');
}

function showAuthPrompt(message) {
  stopTerminalLoading();
  surfaceScreenCache.clear();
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
  return 'Ready';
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

function syncControlLockState() {
  const surf = getSelectedSurfaceObj();
  const key = surf ? surf.uuid || surf.ref : null;
  const confirmed = Boolean(key) && appState.screenConfirmedFor === key;
  const ready = Boolean(surf) && confirmed && !appState.sendingPrompt;

  for (let i = 0; i < keyButtons.length; i++) {
    keyButtons[i].disabled = !ready;
  }
  els.promptInput.disabled = !Boolean(surf) || !confirmed || appState.sendingPrompt;
  els.sendBtn.disabled = !ready || els.promptInput.value.trim().length === 0;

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

function renderTeamPulse(workspaces) {
  let attention = 0;
  let working = 0;
  let ready = 0;
  for (const ws of workspaces) {
    if (ws.status === 'needs_input' || ws.unreadCount > 0) attention++;
    else if (ws.status === 'working') working++;
    else ready++;
  }

  const parts = [];
  if (attention > 0) parts.push(`${attention} needs you`);
  if (working > 0) parts.push(`${working} working`);
  if (ready > 0 || parts.length === 0) parts.push(`${ready} ready`);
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
  const isApproval = ws.status === 'needs_input';

  const card = document.createElement('div');
  card.className = 'attention-card';

  const top = document.createElement('div');
  top.className = 'card-top';

  const idWrap = document.createElement('div');
  idWrap.className = 'card-identity';

  const dot = document.createElement('span');
  dot.className = `dot ${isApproval ? 'dot-needs_input' : 'dot-ready'}`;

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
      tone: isApproval ? 'warn' : 'good',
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

  if (ws.unreadCount > 0) {
    const readBtn = document.createElement('button');
    readBtn.type = 'button';
    readBtn.className = 'btn btn-secondary';
    readBtn.textContent = 'Mark read';
    readBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await apiFetch('/api/notifications/read', {
          method: 'POST',
          body: JSON.stringify({ workspace: ws.ref }),
        });
        showToast('Marked read');
      } catch (err) {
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
  dot.className = `dot ${isWorking ? 'dot-working' : ws.status === 'ended' ? 'dot-ended' : 'dot-ok'}`;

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
  const allWorkspaces = snapshot.workspaces || [];
  renderTeamPulse(allWorkspaces);

  const query = appState.searchQuery.trim();
  const filtered = allWorkspaces.filter((ws) => matchesFilter(ws, query));

  const attention = [];
  const working = [];
  const ready = [];

  for (const ws of filtered) {
    if (ws.status === 'needs_input' || ws.unreadCount > 0) {
      attention.push(ws);
    } else if (ws.status === 'working') {
      working.push(ws);
    } else {
      ready.push(ws);
    }
  }

  // Sort Needs You so needs_input comes first
  attention.sort((a, b) => (b.status === 'needs_input' ? 1 : 0) - (a.status === 'needs_input' ? 1 : 0));

  const hasUnread = (snapshot.notifications || []).some((n) => !n.isRead);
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

function renderSnapshot(snapshot) {
  handleBridgeEpoch(snapshot.bridgeEpoch);
  appState.snapshot = snapshot;
  rebuildNotificationIndex(snapshot);
  appState.lastSyncAt = new Date().toISOString();

  renderHealthBanner(snapshot);
  renderCaffeinateButton(snapshot.caffeinate);
  if (snapshot.health?.cmuxReachable && !snapshot.staleSince) {
    setConnection('ok', 'Live');
  }

  const changed = snapshot.revision !== appState.lastRenderedRevision;
  if (changed) {
    appState.lastRenderedRevision = snapshot.revision;
    if (isDeckHidden()) {
      appState.rosterDirty = true;
    } else {
      renderTeamRoster(snapshot);
    }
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
  // Long inline box-drawing runs collapsed into a sleek short hairline tick
  { cls: 'tk-inline-rule', pattern: '[─━═]{6,}' },
  // Box-drawing / TUI chrome borders
  { cls: 'tk-chrome', pattern: '[─━│┃┌┐└┘├┤┬┴┼╭╮╰╯═║╔╗╚╝╠╣╦╩╬]+' },
  // Active Braille spinners (full non-blank Braille block U+2801..U+28FF)
  { cls: 'tk-spinner', pattern: '[\\u2801-\\u28FF]' },
  // Progress / context meter blocks (e.g. ■■■■□)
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
      '(?<![A-Za-z0-9_])gemini[\\s-]*4(?:\\.\\d+)?[\\s-]*neon(?![A-Za-z0-9_])|(?<=[◆◇]\\s)neon(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-carbon',
    pattern:
      '(?<![A-Za-z0-9_])gemini[\\s-]*4(?:\\.\\d+)?[\\s-]*carbon(?![A-Za-z0-9_])|(?<=[◆◇]\\s)carbon(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gemini-flash',
    pattern:
      '(?<![A-Za-z0-9_])gemini(?:[\\s-]*\\d+(?:\\.\\d+)?)?[\\s-]*flash(?:[\\s-]*(?:lite|preview|exp|thinking|latest))?(?![A-Za-z0-9_])',
  },
  {
    cls: 'tk-model-gemini',
    pattern:
      '(?<![A-Za-z0-9_])(?:gemini(?:[\\s-]*\\d+(?:\\.\\d+)?)?[\\s-]*(?:hydrogen|ultra|pro|nano|thinking|live|preview|exp)(?:[\\s-]*(?:preview|exp|latest))?|gemini[\\s-]*\\d+(?:\\.\\d+)?|gemma[\\s-]*\\d+(?:\\.\\d+)?(?:[\\s-]*(?:it|pt|\\d+b))?|antigravity)(?![A-Za-z0-9_])|(?<=[◆◇]\\s)hydrogen(?![A-Za-z0-9_])',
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
const TERM_PROMPT_LINE_RE = /^(\s*)([>❯])(\s+\S.*)$/;
const TERM_HOLLOW_DOT_RE = /^(\s*(?:[└├│]\s*)?)([○◯])(\s+)(.*)$/;
const TERM_SOLID_DOT_RE = /^(\s*(?:[└├│]\s*)?)([●•⏺])(\s+)(.*)$/;
const TERM_SPINNER_LINE_RE = /^(\s*)([\u2801-\u28FF])(\s+)(.*)$/;
const TERM_DIAMOND_LINE_RE = /^(\s*)([◆◇])(\s+)(.*)$/;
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

function renderSemanticTerminalLine(line) {
  // 1. Pure horizontal divider lines (collapse wrapped 120-col ASCII/box rules into one sleek hairline)
  if (TERM_RULE_LINE_RE.test(line)) {
    return {
      lineClass: 'term-line-rule',
      html: '<span class="term-rule" aria-hidden="true"></span>',
    };
  }

  // 2. User prompt lines (`> ...` or `❯ ...`)
  const promptMatch = line.match(TERM_PROMPT_LINE_RE);
  if (promptMatch) {
    const [, indent, caret, rest] = promptMatch;
    return {
      lineClass: 'term-line-prompt',
      html: `${escapeHtml(indent)}<span class="tk-prompt-caret">${escapeHtml(caret)}</span>${highlightTerminalLine(rest)}`,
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

function renderSingleTerminalLine(line, inDiffHunk) {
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

function resetTerminalDom(placeholderText) {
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
  els.terminalOutput.textContent = placeholderText;
}

function applyDomSpliceOp(op) {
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
  for (let i = 0; i < insertLines.length; i++) {
    const rendered = renderSingleTerminalLine(insertLines[i], inDiff);
    newMeta[i] = { inDiffIn: inDiff, inDiffOut: rendered.nextInDiff };
    inDiff = rendered.nextInDiff;
    frag.append(createTerminalLineNode(rendered));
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
}

function rebuildAllTerminalDom() {
  stopTerminalLoading();
  const lines = appState.terminalLines;
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) {
    appState.terminalShowingPlaceholder = true;
    appState.terminalLineMeta = [];
    appState.renderedTerminalLines = [];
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
          applyDomSpliceOp(patch);
          if (
            !appState.terminalShowingPlaceholder &&
            els.terminalOutput.childNodes.length !== nextLines.length
          ) {
            rebuildAllTerminalDom();
          } else {
            appState.renderedTerminalLines = nextLines.slice();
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
        appState.screenConfirmedFor = null;
        showToast(`Read error: ${payload.error}`);
        syncControlLockState();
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
  saveCurrentDraft();
  appState.selectionGen++;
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

  // Clear unread notifications for this workspace when opening
  const ws = getSelectedWorkspaceObj();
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
  stopTerminalLoading();
  saveCurrentDraft();
  dismissKeyboard();
  appState.selectionGen++;
  appState.selectedWorkspace = null;
  appState.selectedSurface = null;
  appState.screenConfirmedFor = null;
  appState.lastScreenRev = 0;
  appState.lastSurfaceStripSig = '';

  els.surfaceView.classList.add('hidden');
  els.deckView.classList.remove('hidden');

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
    showToast('Wait for session sync before sending');
    return false;
  }
  if (!text) return false;

  appState.sendingPrompt = true;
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
    syncControlLockState();
  }
}

async function sendKey(key, force = true) {
  if (!isControlReady()) {
    showToast('Wait for session sync before sending');
    return;
  }
  appState.sendingPrompt = true;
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
    els.promptInput.style.height = '30px';
    els.promptInput.style.height = `${Math.max(30, Math.min(els.promptInput.scrollHeight, 112))}px`;
  });
}

async function bootstrap() {
  // Handle one-scan QR pairing (?pair=...) immediately and scrub URL history
  const params = new URLSearchParams(window.location.search);
  const pairCode = params.get('pair');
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

  try {
    const res = await fetch('/api/health', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    handleBridgeEpoch(data.bridgeEpoch);
    appState.authRequired = Boolean(data.authRequired);
    els.logoutBtn.classList.toggle('hidden', !appState.authRequired);
    if (data.caffeinate) renderCaffeinateButton(data.caffeinate);

    if (res.status === 403 || data.authCode === 'forbidden_user') {
      showForbidden(data.error);
      return;
    }
    if (data.authRequired && !data.authenticated) {
      showAuthPrompt('');
      return;
    }
    els.authOverlay.classList.add('hidden');
    if (!document.hidden) {
      connectStream();
    }
  } catch {
    setConnection('error', 'Offline');
    setTimeout(bootstrap, 2500);
  }
}

/* Event Bindings */
els.awakeToggleBtn.addEventListener('click', async () => {
  if (appState.caffeinateBusy) return;
  appState.caffeinateBusy = true;
  els.awakeToggleBtn.disabled = true;
  try {
    const next = !appState.caffeinateActive;
    const res = await apiFetch('/api/caffeinate', {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    renderCaffeinateButton(res);
    showToast(res.active ? 'Mac staying awake (caffeinate on)' : 'Mac sleep allowed (caffeinate off)');
  } catch (err) {
    showToast(err.message);
  } finally {
    appState.caffeinateBusy = false;
    els.awakeToggleBtn.disabled = false;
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

$('refresh-btn').addEventListener('click', async () => {
  try {
    const state = await apiFetch('/api/state');
    appState.lastRenderedRevision = null;
    renderSnapshot(state);
    showToast('Synced');
  } catch (err) {
    showToast(err.message);
  }
});

$('mark-all-read-btn').addEventListener('click', async () => {
  try {
    await apiFetch('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify({ all: true }),
    });
    showToast('All marked read');
  } catch (err) {
    showToast(err.message);
  }
});

els.logoutBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    if (!res.ok && res.status !== 401) {
      const data = await res.json().catch(() => ({}));
      showToast(data.error || `Could not sign out (${res.status})`);
      return;
    }
    showAuthPrompt('Signed out.');
  } catch {
    showToast('Could not sign out — check connection and try again.');
  }
});

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = els.authTokenInput.value.trim();
  if (!token) return;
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
  }
});

// New Session Modal
function openNewWsModal() {
  els.newWsError.classList.add('hidden');
  els.newWsOverlay.classList.remove('hidden');
  els.wsNameInput.focus();
}

function closeNewWsModal() {
  els.newWsOverlay.classList.add('hidden');
}

$('new-ws-btn').addEventListener('click', openNewWsModal);
$('close-new-ws').addEventListener('click', closeNewWsModal);
$('cancel-new-ws').addEventListener('click', closeNewWsModal);
els.newWsOverlay.addEventListener('click', (e) => {
  if (e.target === els.newWsOverlay) closeNewWsModal();
});

els.newWsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await apiFetch('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({
        name: els.wsNameInput.value.trim() || undefined,
        cwd: els.wsCwdInput.value.trim() || undefined,
        command: els.wsCmdInput.value.trim() || undefined,
      }),
    });
    els.wsNameInput.value = '';
    els.wsCwdInput.value = '';
    els.wsCmdInput.value = '';
    closeNewWsModal();
    showToast('Session launched');
  } catch (err) {
    els.newWsError.textContent = err.message;
    els.newWsError.classList.remove('hidden');
  }
});

// Detail view controls
$('back-btn').addEventListener('click', closeSurfaceView);
setupEdgeSwipeBack();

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

void bootstrap();
