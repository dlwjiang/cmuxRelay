export type AgentActivityState = 'working' | 'needs_input' | 'idle' | 'ended' | 'unknown';
export type SurfaceRole = 'agent' | 'server' | 'shell';

export interface AgentInfo {
  kind: string;
  status: AgentActivityState;
  lastActivityAt?: string;
  surfaceRef?: string;
}

export interface StatusPill {
  key: string;
  value: string;
  color?: string;
  icon?: string;
}

export interface LogEntry {
  level: string;
  source?: string;
  message: string;
  timestamp?: string;
}

export interface SidebarMetadata {
  available: boolean;
  cwd?: string;
  gitBranch?: string;
  gitDirty?: boolean;
  pr?: string;
  prLabel?: string;
  ports: number[];
  progress?: number | null;
  progressLabel?: string;
  statuses: StatusPill[];
  agents: AgentInfo[];
  logs: LogEntry[];
}

export interface SurfaceSummary {
  ref: string;
  uuid?: string;
  title: string;
  type: 'terminal' | 'browser' | 'simulator' | 'agent-session' | 'other';
  role?: SurfaceRole;
  activity?: AgentActivityState;
  url?: string;
  selected: boolean;
  focused: boolean;
  paneRef: string;
  workspaceRef: string;
  windowRef: string;
}

export interface WorkspaceSummary {
  ref: string;
  uuid?: string;
  windowRef: string;
  title: string;
  selected: boolean;
  active: boolean;
  unreadCount: number;
  status: AgentActivityState;
  justFinished?: boolean;
  sidebar: SidebarMetadata;
  surfaces: SurfaceSummary[];
}

export interface NotificationItem {
  id: string;
  title: string;
  subtitle?: string;
  body?: string;
  workspaceRef?: string;
  surfaceRef?: string;
  isRead: boolean;
  timestamp?: string;
}

export type HealthErrorCode =
  | 'missing_socket'
  | 'cmux_only'
  | 'bad_password'
  | 'parse_error'
  | 'timeout'
  | 'unknown';

export interface HealthStatus {
  ok: boolean;
  mockMode: boolean;
  cmuxReachable: boolean;
  socketMode?: string;
  socketPath?: string;
  socketState?: string;
  transport?: 'socket' | 'cli' | 'mock';
  version?: string;
  bridgeVersion?: string;
  bridgeEpoch?: string;
  observedAt?: string;
  errorCode?: HealthErrorCode;
  hint?: string;
  error?: string;
}

export interface StateSnapshot {
  revision: string;
  bridgeVersion?: string;
  bridgeEpoch?: string;
  timestamp: string;
  staleSince?: string;
  enrichmentPending?: boolean;
  health: HealthStatus;
  caffeinate?: {
    supported: boolean;
    active: boolean;
  };
  badgeCount?: number;
  workspaces: WorkspaceSummary[];
  notifications: NotificationItem[];
}

export type BriefPhase = 'needs_decision' | 'ready' | 'working' | 'idle' | 'ended';

export interface BriefChoice {
  label: string;
  sendText?: string;
  sendKey?: string;
  submit?: boolean;
  tone?: 'primary' | 'neutral' | 'danger';
}

export interface BriefHighlight {
  label: string;
  tone?: 'neutral' | 'good' | 'warn' | 'accent';
}

export interface BriefActivityItem {
  kind: 'user' | 'agent' | 'milestone' | 'notification';
  text: string;
  time?: string;
}

export interface AgentBrief {
  phase: BriefPhase;
  headline: string;
  lastUserPrompt?: string;
  summaryLines: string[];
  pendingPrompt?: {
    question: string;
    command?: string;
    choices: BriefChoice[];
  };
  highlights: BriefHighlight[];
  activity: BriefActivityItem[];
  quickReplies: BriefChoice[];
  rawLineCount: number;
}

export interface ScreenSnapshot {
  workspaceRef?: string;
  surfaceRef: string;
  text: string;
  lines: number;
  truncated: boolean;
  fetchedAt: string;
  hash: string;
  rev?: number;
  epoch?: string;
  selectionGen?: number;
  brief?: AgentBrief;
}

export interface ScreenDelta {
  epoch: string;
  workspaceRef?: string;
  surfaceRef: string;
  baseRev: number;
  rev: number;
  hash: string;
  fetchedAt: string;
  lines: number;
  truncated: boolean;
  selectionGen?: number;
  dropHead: number;
  start: number;
  deleteCount: number;
  insertLines: string[];
  totalLines: number;
}

export type GitDiffState = 'clean' | 'untracked_only' | 'dirty' | 'truncated' | 'error';

export interface GitDiffResult {
  cwd: string;
  isGitRepo: boolean;
  branch?: string;
  diffState: GitDiffState;
  statusShort: string;
  diff: string;
  truncated: boolean;
  error?: string;
}

export interface CmuxEventFrame {
  seq?: number;
  bootId?: string;
  name: string;
  category?: string;
  workspaceRef?: string;
  workspaceUuid?: string;
  surfaceRef?: string;
  surfaceUuid?: string;
  gap?: boolean;
  isAck?: boolean;
  isHeartbeat?: boolean;
  receivedAt: string;
}

export interface SendTextOptions {
  workspace?: string;
  surface: string;
  text: string;
  mode?: 'paste' | 'send';
  submit?: boolean;
  force?: boolean;
}

export interface SendKeyOptions {
  workspace?: string;
  surface: string;
  key: string;
  force?: boolean;
}

export interface NewWorkspaceOptions {
  name?: string;
  cwd?: string;
  command?: string;
}

export class AmbiguousMutationError extends Error {
  readonly outcomeUnknown = true;
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousMutationError';
  }
}

export interface ReadScreenOptions {
  workspace?: string;
  surface: string;
  lines?: number;
  scrollback?: boolean;
  priority?: 'interactive' | 'background';
}

export interface CmuxClient {
  getHealth(options?: { force?: boolean; cached?: boolean }): Promise<HealthStatus>;
  getState(options?: {
    force?: boolean;
    awaitSidebars?: boolean;
    onSidebarsHydrated?: () => void;
  }): Promise<StateSnapshot>;
  readScreen(params: ReadScreenOptions): Promise<ScreenSnapshot>;
  sendText(options: SendTextOptions): Promise<void>;
  sendKey(options: SendKeyOptions): Promise<void>;
  selectWorkspace(workspace: string): Promise<void>;
  newWorkspace(options: NewWorkspaceOptions): Promise<{ raw: string }>;
  closeSurface(params: { workspace?: string; surface: string }): Promise<void>;
  markNotificationRead(params: { id?: string; workspace?: string; all?: boolean }): Promise<void>;
  dismissNotification(params: { id?: string; allRead?: boolean }): Promise<void>;
  clearStatus?(params: { workspace: string; key: string }): Promise<void>;
  startEventStream(onEvent: (event: CmuxEventFrame) => void): () => void;
  getMetrics?(): Record<string, number>;
  dispose?(): Promise<void>;
}
