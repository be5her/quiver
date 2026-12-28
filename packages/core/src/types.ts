import type { NetScanHost } from './net-scan';
import type { NetworkConfig } from './network';
import type { ActivityBarLayout } from './activity-bar';
import type { BackgroundConfig } from './background';
import type { McpAgent, McpRecordingStatus } from './models/mcp-recording';
import type { AgentCallDecision, ApprovalOutcome, ApprovalRequest, PendingApproval } from './approvals';
import type { AutoRunApi } from './auto-run';
import type { AgentPermissionRule, AgentPermissions } from './permissions';
import type { LogsSession } from './models/logs';
import type { z } from 'zod';

export type Caller = 'ui' | 'mcp' | 'cli' | 'system';

export interface Entity {
  id: string;
}

export interface WorkspaceInfo {
  id: string;
  path: string;
  name: string;
}

export interface RecentWorkspace extends WorkspaceInfo {
  lastOpenedAt: string;
}

export interface Variable {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
  /** Secret values are stored encrypted per machine, never in committed files. */
  secret?: boolean;
}

export interface McpConfig {
  enabled: boolean;
  port: number;
  /** Mirrors `permissions.mode === 'allow'` for older builds. Setting it alone switches the mode between `read-only` and `allow`. */
  allowMutating: boolean;
  /** What agents may call: the mode for mutating calls no rule matches, and the rules for every workspace. */
  permissions: AgentPermissions;
  /** Each workspace's own rules, by workspace id, which come before `permissions.rules`. Per machine, never in the project. */
  workspaceRules: Record<string, AgentPermissionRule[]>;
  /** Every MCP call is refused while true; the tool list stays as it is. */
  paused: boolean;
}

/** A favourite Teleport resource, shown at the top of the Teleport sidebar. */
export interface TeleportPin {
  /** Proxy address of the cluster the resource lives in. */
  proxy: string;
  kind: 'db' | 'kube';
  name: string;
}

/** App-wide Teleport settings. Sessions live in the standard tsh home, shared with the terminal. */
export interface TeleportConfig {
  /** Proxy addresses of the clusters to show, e.g. `teleport.example.com:443`. Profiles tsh already knows are added automatically. */
  proxies: string[];
  pins: TeleportPin[];
  /** Optional explicit tsh binary (or wrapper command). Empty means discover it. */
  tshPath: string;
  /** Start `tsh login` on launch for every cluster whose certificate has expired: the startup half of `autoRenew`. */
  loginOnLaunch: boolean;
  /** Keep me logged in: proxies whose certificate is renewed with `tsh login` when it is about to expire or has expired. */
  autoRenew: string[];
  /**
   * Sign in inside Quiver: proxies whose `tsh login` runs with `--browser=none` and opens the SSO link in a Quiver window
   * with its own saved cookies, so the identity provider (GitHub) remembers you and later logins need no form.
   */
  inAppSignIn: string[];
  /** Kubernetes clusters marked protected: actions need the cluster name typed, and agents are refused. */
  protectedKubes: TeleportKubeRef[];
  /** Let agents run Kubernetes actions and port forwards on protected clusters too. Off by default. */
  agentActionsOnProtected: boolean;
}

/** A certificate renewal (Keep me logged in) started, opened the browser, or ended. Sent with `teleport.changed` reason `renewal`. */
export interface TeleportRenewalEvent {
  proxy: string;
  /** Short name of the cluster, for messages. */
  label: string;
  phase: 'start' | 'browser' | 'ok' | 'failed' | 'cancelled';
  /** The attempt opens (or opened) a browser window for SSO. */
  browser: boolean;
  /** No Quiver window was in front when this happened: the window shows a system notification as well as a toast. */
  background: boolean;
  /** The sign-in happens in a Quiver window (Sign in inside Quiver), not the system browser. */
  inApp?: boolean;
  message?: string;
}

/** A Kubernetes cluster of a Teleport cluster. */
export interface TeleportKubeRef {
  /** Proxy address of the Teleport cluster. */
  proxy: string;
  name: string;
}

/** A port Quiver handed to a mock server on this machine. New servers in any project avoid every recorded port. */
export interface MockPortRecord {
  port: number;
  /** Folder of the workspace the server lives in. */
  workspace: string;
  serverId: string;
  name: string;
}

export interface MockConfig {
  ports: MockPortRecord[];
}

export interface GlobalConfig {
  theme: 'system' | 'light' | 'dark';
  /** Colour palette key from `PALETTES`; unknown keys fall back to the default. */
  palette: string;
  recentWorkspaces: RecentWorkspace[];
  /** Workspace paths reopened on startup. */
  openWorkspaces: string[];
  globalVariables: Variable[];
  mcp: McpConfig;
  teleport: TeleportConfig;
  mock: MockConfig;
  updates: UpdatesConfig;
  /** The user's order of the activity bar and the modules hidden from it. */
  activityBar: ActivityBarLayout;
  /** How the API client, realtime connections and GraphQL introspection reach the network: the proxy. */
  network: NetworkConfig;
  /** Start at login and keep running with no window, on this machine. */
  background: BackgroundConfig;
}

/** Which releases the in-app updater follows. `beta` adds the Windows prereleases built from main when the Beta workflow is run. */
export type UpdateChannel = 'stable' | 'beta';

export interface UpdatesConfig {
  channel: UpdateChannel;
}

/** Storage exposed to commands. Implemented over the `.quiver` folder of a workspace. */
export interface StoreApi {
  list<T extends Entity>(collection: string): Promise<T[]>;
  get<T extends Entity>(collection: string, id: string): Promise<T | undefined>;
  put<T extends Entity>(collection: string, item: T): Promise<T>;
  remove(collection: string, id: string): Promise<boolean>;
  /** Per-machine, gitignored JSON documents under `.quiver/local`. */
  readLocal<T>(name: string, fallback: T): Promise<T>;
  writeLocal<T>(name: string, value: T): Promise<void>;
  /** Append-only JSON lines logs under `.quiver/local`. */
  appendLog(name: string, entry: unknown): Promise<void>;
  readLog<T>(name: string, limit: number): Promise<T[]>;
  /** Replaces a log with these entries, oldest first, in one step: a reader sees the old log or the new one, never part of either. */
  writeLog(name: string, entries: unknown[]): Promise<void>;
  clearLog(name: string): Promise<void>;
}

export interface WorkspaceApi extends WorkspaceInfo {
  store: StoreApi;
  getState<T>(key: string, fallback: T): Promise<T>;
  setState<T>(key: string, value: T): Promise<void>;
}

export interface WebResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  /** The body as bytes, only when the request asked for `binary` (a file export); `text` is then empty. */
  bytes?: Uint8Array;
}

/**
 * Persistent browser sessions, one cookie jar per partition, kept by the host per machine (never in
 * the project). A sign-in happens in a window the user drives; requests then carry its cookies, and
 * cookies the answers set are kept.
 */
export interface WebSignInOptions {
  partition: string;
  url: string;
  title: string;
  done(url: string): boolean | Promise<boolean>;
  /**
   * Open the window hidden and show it only when the sign-in is not done `afterMs` after it started, i.e. when the page
   * waits for the user (a login form, a consent screen). A sign-in the saved cookies complete never shows a window.
   * `allowed` is asked at that moment: false closes the window instead and resolves false. Without this the window
   * shows as soon as its page is ready.
   */
  reveal?: { afterMs: number; allowed(): boolean; onReveal?(): void };
  /** Aborting closes the window and resolves false (e.g. the process the sign-in was for has ended). */
  signal?: AbortSignal;
}

export interface WebSessionsApi {
  /**
   * Open a window on `url` in the partition and resolve true once `done` holds for a page that
   * finished loading, or false when the user closes the window first. A second call for the same
   * partition focuses the open window and shares its outcome.
   */
  signIn(options: WebSignInOptions): Promise<boolean>;
  /** A request with the partition's cookies. `binary` answers with `bytes` instead of `text`, for downloads. */
  fetch(partition: string, url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; binary?: boolean }): Promise<WebResponse>;
  /** A cookie the partition holds for `url`, or null. */
  cookie(partition: string, url: string, name: string): Promise<string | null>;
  /**
   * Keep a cookie the server set for the browser session only (no expiry, so it is gone when the app
   * quits) for `maxAgeS` seconds instead. A cookie that has an expiry is left as it is. Answers
   * whether the partition holds the cookie.
   */
  keepCookie(partition: string, url: string, name: string, maxAgeS: number): Promise<boolean>;
  /** Forget everything the partition stored: cookies, storage and cache. */
  clear(partition: string): Promise<void>;
}

export interface SecretsApi {
  readonly available: boolean;
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
  /**
   * A secret the host hands in by name, which wins over what this machine stores: the headless CLI reads
   * `QUIVER_SECRET_<NAME>` variables and its `--secrets` file. Absent in the app. Such a value is never written down.
   */
  lookup?(name: string): string | undefined;
}

/**
 * A change to the global config: a patch, or a function returning one from the config as it is on disk when the write
 * happens. Use the function when the patch carries a whole nested section built from what was read, so a concurrent
 * change to that section (the other process, another call) is not overwritten with a stale copy.
 */
export type ConfigUpdate = Partial<GlobalConfig> | ((current: GlobalConfig) => Partial<GlobalConfig>);

/** The system clipboard, to put something there for the user. Write-only on purpose: nothing in Quiver may read what the user copied. */
export interface ClipboardApi {
  /** Replaces what the clipboard holds. */
  writeText(text: string): Promise<void>;
}

/** What the host (Electron main process, or a CLI) gives to commands. */
export interface HostApi {
  readonly version: string;
  /** Per-machine app data folder (the Electron user data folder). Absent in hosts without one; modules then keep that state in memory. */
  readonly dataDir?: string;
  /** Native dialogs, present when the host has a window. */
  dialogs?: {
    pickFile(options?: { title?: string; filters?: { name: string; extensions: string[] }[]; defaultPath?: string }): Promise<string | undefined>;
  };
  /** Present in the app; absent in the headless CLI. */
  clipboard?: ClipboardApi;
  /** Opens a folder in the system's file manager; present when the host has a window. */
  revealFolder?(folder: string): Promise<void>;
  config: {
    get(): GlobalConfig;
    /** A patch, or a function of the config as it is on disk at the moment of the write returning one (see `ConfigUpdate`). */
    update(patch: ConfigUpdate): Promise<GlobalConfig>;
  };
  workspaces: {
    list(): WorkspaceInfo[];
    get(id: string): WorkspaceApi | undefined;
    open(path: string): Promise<WorkspaceApi>;
    close(id: string): Promise<void>;
    /** Opens a native folder picker when the host has a UI. */
    pickFolder?(): Promise<string | undefined>;
  };
  secrets: SecretsApi;
  /** Browser sessions for services that sign in through a web page. Present when the host has windows. */
  web?: WebSessionsApi;
  /** Asks the user about an agent's call the permissions say to ask about. Absent in hosts without a UI, where such calls are refused. */
  approvals?: {
    /** `signal` aborts when the agent goes away, which refuses the call instead of leaving it waiting. */
    request(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalOutcome>;
  };
  /**
   * What may start by itself on this machine: the approvals of committed items the user ran here (see `AutoRunApi`).
   * Absent in hosts without one; nothing then starts by itself and no tunnel command runs.
   */
  autoRun?: AutoRunApi;
  /** Broadcast an event to every UI surface. */
  emit<E extends HostEventName>(event: E, payload: HostEvents[E]): void;
}

export interface CommandContext {
  caller: Caller;
  workspace?: WorkspaceApi;
  host: HostApi;
  /** The agent behind an `mcp` call, as the MCP layer identified it. */
  agent?: McpAgent;
  /** Aborts when the caller goes away: an MCP client's connection closed or it cancelled the call. */
  signal?: AbortSignal;
  /**
   * Set by the registry for an `mcp` call: whether the call was let through as one that changes data: its `mutating`
   * said so and the permissions allowed it or the user approved it, or the permissions allow it even as one that
   * changes data (allow mode, an allow rule), whatever `mutating` said. A call the user approved in a prompt that
   * showed it as not changing data gets false. A handler that finds, when it comes to write, more than `mutating` saw
   * (the data changed in between, a redirect) refuses that write unless this is true.
   */
  mutatingAuthorized?: boolean;
}

export type AnyZodObject = z.ZodObject<z.ZodRawShape>;

export interface CommandDefinition<S extends AnyZodObject = AnyZodObject, O = unknown> {
  /** Dotted, stable id such as `api.request.send`. Becomes `api_request_send` as an MCP tool. */
  id: string;
  title: string;
  description: string;
  /** Workspace commands require an open workspace in the context. */
  scope: 'global' | 'workspace';
  /**
   * Destructive or externally visible side effects. Gated for agents.
   * A function decides per call (after input validation), e.g. a query runner that lets reads through.
   */
  mutating?: boolean | ((input: z.infer<S>, ctx: CommandContext) => boolean | Promise<boolean>);
  /**
   * For an agent's call the permissions say to ask about: the refusals the handler would make whatever the user
   * answers (a protected cluster), checked first, so the user is never asked about a call that is refused anyway.
   * Throws to refuse the call without asking.
   */
  beforeApproval?(input: z.infer<S>, ctx: CommandContext): Promise<void>;
  /** What an agent should do instead when the permissions or the user refuse its call, added to the message it gets. */
  refusalHint?(input: z.infer<S>): string | undefined;
  /**
   * What one call does, for a command that does several things (a query runner runs a SELECT or a DROP TABLE), so an
   * agent rule can name it: `db.query.run#ddl`. Optional; a command without it is matched by its id alone.
   */
  actions?: CommandActions<z.infer<S>>;
  /** Hidden commands are plumbing: not listed in the palette or exposed over MCP. */
  hidden?: boolean;
  input: S;
  handler(input: z.infer<S>, ctx: CommandContext): Promise<O>;
  /**
   * The result as an agent (`mcp` caller) gets it: the credentials of what it returns masked. Applied by the registry
   * to every agent's call, never to the UI's or the CLI's. A command that returns a saved definition (a request, a
   * server, a connection) declares it; `packages/mcp/src/redact-coverage.test.ts` fails for a visible command that neither declares it
   * nor says why it needs none.
   */
  redact?: (result: O, input: z.infer<S>, ctx: CommandContext) => O | Promise<O>;
  /**
   * An error the handler threw, as an agent gets it: the secret values this command knows of scrubbed from it. The
   * registry then masks the credentials of the URLs in its message and details (`scrubAgentError`) for every
   * agent's call, this hook or not. Must keep the error's code.
   */
  scrubError?: (err: unknown, input: z.infer<S>, ctx: CommandContext) => unknown | Promise<unknown>;
}

/** The actions a command declares, for agent rules (`CommandDefinition.actions`). */
export interface CommandActions<I = unknown> {
  /** Every action a call can have, e.g. `select`, `insert`, `ddl`. */
  list: readonly string[];
  /**
   * The action of one call, from its validated input: one of `list`. Total and cheap (no network). When it throws,
   * the call's action counts as unknown and only the rules for the whole command apply to it.
   */
  of(input: I, ctx: CommandContext): string | Promise<string>;
  /** One line per action, for the rules editor. */
  describe?: Record<string, string>;
}

/** A command's actions as `mcp.permissions.actions` lists them. */
export interface CommandActionsInfo {
  commandId: string;
  actions: string[];
  describe: Record<string, string>;
}

export interface CommandMeta {
  id: string;
  module: string;
  title: string;
  description: string;
  scope: 'global' | 'workspace';
  /** True when the command may mutate; see `conditional` for commands that decide per call. */
  mutating: boolean;
  /** The command is only gated for some inputs, e.g. write statements in a query runner. */
  conditional: boolean;
  hidden: boolean;
  /** True when the command runs with an empty input object, so it can be triggered from a palette. */
  noInput: boolean;
}

export interface ModuleMain {
  id: string;
  commands: CommandDefinition[];
  /**
   * The committed collections this module keeps in the workspace store, with the schema of their items. A save into
   * one keeps the fields of the stored item that the schema does not know, so a file a newer Quiver wrote loses
   * nothing when this version saves it.
   */
  collections?: Record<string, z.ZodType>;
  /** Called once when the host has loaded its config, before workspaces reopen. Use for app-wide pollers. */
  onStart?(host: HostApi): Promise<void> | void;
  /** Called once on shutdown, after workspaces closed. Kill child processes here. */
  onStop?(host: HostApi): Promise<void> | void;
  /**
   * Called once per workspace when it is opened. Use for listeners, pools, local servers. The modules' hooks run at the
   * same time; opening a workspace and serving MCP wait for them, the window at startup does not.
   */
  onWorkspaceOpen?(ws: WorkspaceApi, host: HostApi): Promise<void> | void;
  /**
   * Called after every module's onWorkspaceOpen, with nobody waiting: for what may take long, like connecting to a
   * server. The workspace can close meanwhile, so check `host.workspaces.get(ws.id) === ws` before starting something.
   */
  onWorkspaceOpened?(ws: WorkspaceApi, host: HostApi): Promise<void> | void;
  onWorkspaceClose?(ws: WorkspaceApi, host: HostApi): Promise<void> | void;
}

/** Where the in-app updater stands. Fed by electron-updater from the manifests of the GitHub release. */
export type UpdateStatus = 'idle' | 'checking' | 'available' | 'none' | 'downloading' | 'downloaded' | 'error';

export interface UpdateState {
  /** False in development builds; `reason` says why. */
  supported: boolean;
  /** True when this build can replace itself in place. Otherwise the UI links to `url` for a manual download. */
  installable: boolean;
  reason?: string;
  /** The running version. */
  current: string;
  status: UpdateStatus;
  /** The newer version, once one is known. */
  version?: string;
  releaseDate?: string;
  /** The release page on GitHub: notes, or the manual download. */
  url?: string;
  progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number };
  error?: string;
  checkedAt?: string;
  /** Whether the last check was started by the user or by the launch timer. */
  trigger?: 'manual' | 'auto';
  /** The channel the next check follows, from the global config. */
  channel: UpdateChannel;
  /** True where beta builds are published and can install themselves: Windows installs, for now. */
  betaSupported: boolean;
}

/** Implemented by the Electron host; absent in smoke runs and in hosts without an updater. */
export interface UpdatesApi {
  state(): UpdateState;
  check(trigger: 'manual' | 'auto'): Promise<UpdateState>;
  download(): Promise<UpdateState>;
  install(): Promise<void>;
}

/** Events broadcast from host to UI. */
export interface HostEvents {
  'workspace.changed': { workspaces: WorkspaceInfo[] };
  'config.changed': { config: GlobalConfig };
  'store.changed': { workspaceId: string; collection: string };
  'state.changed': { workspaceId: string; key: string };
  'mcp.status': { running: boolean; port: number; error?: string };
  'mcp.call': { tool: string; workspaceId?: string; ok: boolean; durationMs: number; at: string; agent?: string; decision?: AgentCallDecision | null; action?: string | null };
  /** An agent's call waits for the user to allow or deny it. */
  'mcp.approval.requested': PendingApproval;
  /** The agent activity feed got a call (`call`), or approvals were asked, answered or timed out (`approvals`). */
  'mcp.activity': { reason: 'call' | 'approvals'; pending: number };
  /** The recording of agent calls started, paused, ended or was dropped, or a call was recorded. Bursts of calls arrive as one event. */
  'mcp.recording': McpRecordingStatus;
  /** Teleport session status, login progress, pins or tunnel list changed. Fetch teleport.status for details. */
  'teleport.changed': { reason: 'status' | 'tunnels' | 'login' | 'pins' | 'protected' | 'renewal'; renewal?: TeleportRenewalEvent };
  /** Kubernetes: the local history changed, a followed log stream has new lines or ended, or a port forward started, stopped or exited. */
  'teleport.kube.changed': { reason: 'history' | 'stream' | 'forwards'; runId?: string };
  /**
   * API client: a collection run started, moved on or finished (`runId`; fetch api.run.get), a streamed response got items or
   * ended (`streamId`; read api.request.stream.read), or a download of a send given a `sendId` got further (`received` bytes).
   */
  'api.changed': { workspaceId: string; reason: 'run' | 'stream' | 'progress'; runId?: string; streamId?: string; sendId?: string; received?: number };
  /**
   * The user's send, run, introspection, token request or realtime connect carried a secret to an origin for the first
   * time, so it is trusted: agents may now send this workspace's secrets there. The window says so once.
   */
  'secrets.originTrusted': { workspaceId: string; origin: string };
  /** A mock server started or stopped, its definition changed, or it captured requests. */
  'mock.changed': { workspaceId: string; serverId: string; reason: 'status' | 'requests' | 'servers' };
  /** A WebSocket or SSE connection changed state, its definition changed, or messages arrived. */
  'realtime.changed': { workspaceId: string; connectionId: string; reason: 'status' | 'messages' | 'connections' };
  /** MCP inspector: a server connected or dropped, its definition changed, its tool/resource/prompt lists changed, or the log grew. */
  'mcp.changed': { workspaceId: string; serverId: string; reason: 'status' | 'servers' | 'lists' | 'log' };
  /** Env files: a dotenv file or .gitignore changed on disk (from Quiver or outside), or a backup was taken. */
  'env.changed': { workspaceId: string; reason: 'files'; path?: string };
  /** Logs: a Grafana sign-in started, finished or ended (`session`, for every connection on that address), or the query history grew. */
  'logs.changed': { reason: 'session' | 'history'; grafanaUrl?: string; workspaceId?: string };
  /** The Grafana session for an address changed (signed in, out, or the check failed); Logs and Redis through Grafana share it. */
  'grafana.changed': { grafanaUrl: string; state: LogsSession['state'] };
  /** Metabase: a sign-in or key check for an address changed (`session`), an API key was stored or cleared on this machine (`secret`), or the query history grew (`history`). */
  'metabase.changed': { reason: 'session' | 'secret' | 'history'; url?: string; connectionId?: string; workspaceId?: string };
  /** The workspace's todo list changed. */
  'todo.changed': { workspaceId: string };
  /** Git: the working tree, index or HEAD changed (`status`), branches or refs moved (`branches`), the stashes changed (`stashes`), the pull request list was refreshed (`prs`), or worktrees were added, removed, locked or switched (`worktrees`). */
  'git.changed': { workspaceId: string; reason: 'status' | 'branches' | 'stashes' | 'prs' | 'worktrees' };
  /** Process runner: saved tasks or scripts changed (`tasks`), a process changed state (`state`), or a run printed output (`output`, throttled). `taskId` is `script:<id>` for a script. */
  'runner.changed': { workspaceId: string; reason: 'tasks' | 'state' | 'output'; taskId?: string; runId?: string };
  /** Queues: connections changed (`connections`), messages were produced or purged (`messages`), or a live consumer got messages or ended (`consumer`); `destination` when one topic or queue was touched. */
  'queues.changed': { workspaceId: string; reason: 'connections' | 'messages' | 'consumer'; connectionId?: string; consumerId?: string; destination?: string };
  /** Tools: a network scan got through more addresses (`done` of `total`), with the host just found, if any. */
  'tools.netscan.progress': { scanId: string; done: number; total: number; host?: NetScanHost };
  /** Tools: an agent had a random string generated into the user's clipboard. Its length and strength, never the value. */
  'tools.random.copied': { agent: string; length: number; strengthBits: number };
  /** A `quiver://` link was opened and waits to be shown: the window takes it with `link.take`. */
  'link.opened': Record<string, never>;
  /** The in-app updater moved: checking, a version found, download progress, downloaded, or an error. */
  'app.update': UpdateState;
}

export type HostEventName = keyof HostEvents;

export interface HostEventMessage<E extends HostEventName = HostEventName> {
  event: E;
  payload: HostEvents[E];
}
