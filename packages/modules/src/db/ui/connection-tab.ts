import { Component, computed, effect, inject, input, linkedSignal, resource, signal, untracked } from '@angular/core';
import { FormField, disabled, form } from '@angular/forms/signals';
import {
  DB_KIND_LABELS,
  DbKindSchema,
  dbAcceptsAnyCertificate,
  dbExtraCaPath,
  defaultPort,
  newDbConnection,
  parseConnectionUrl,
  toErrorPayload,
  type DbAccess,
  type DbConnection,
  type DbConnectionSummary,
  type DbConnectionTest,
  type DbKind,
} from '@quiver/core';
import { AppState, Autofocus, Badge, Button, Checkbox, ContextMenu, HostBridge, Icon, Input, Label, Select, Spinner, TabsState, Toasts, VariableInput, type Tab, type TabComponent } from '@quiver/ui';
import { ChevronDown, ChevronRight, FolderOpen, Link2, PlugZap, Save } from 'lucide';
import { ApiVariables } from '../../api/ui/api-variables';
import { KindIcon } from './kind-icon';
import { GrafanaAccessFields, type GrafanaAccess } from './grafana-access-fields';
import { grafanaAccessTitle } from './kind-icon';
import { TeleportAccessFields, type TeleportAccess } from './teleport-access-fields';

type AccessType = DbAccess['type'];

const ACCESS_LABELS: Record<AccessType, string> = {
  direct: 'Direct',
  teleport: 'Teleport tunnel (tsh proxy db)',
  command: 'Command tunnel (ssh and similar)',
  grafana: 'Grafana data source',
};

function defaultName(conn: DbConnection): string {
  if (conn.kind === 'sqlite') return `${DB_KIND_LABELS.sqlite} ${conn.file.split(/[\\/]/).pop() ?? ''}`.trim();
  if (conn.access.type === 'teleport') return conn.access.database || `${DB_KIND_LABELS[conn.kind]} via Teleport`;
  if (conn.access.type === 'command') return `${DB_KIND_LABELS[conn.kind]} tunnel`;
  if (conn.access.type === 'grafana') return conn.access.datasourceName || 'Redis via Grafana';
  return `${DB_KIND_LABELS[conn.kind]} ${conn.host}`;
}

function relativeToWorkspace(file: string, workspacePath: string): string {
  if (!workspacePath) return file;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const f = norm(file);
  const w = norm(workspacePath);
  const same = navigator.platform.startsWith('Win') ? f.toLowerCase().startsWith(`${w.toLowerCase()}/`) : f.startsWith(`${w}/`);
  return same ? f.slice(w.length + 1) : file;
}

/** Shown under the password field, and instead of the generic refusal, when TLS settings a stored password is bound to changed. */
const PASSWORD_AGAIN = 'These TLS settings changed: enter the password again';

/** Whether an error is the refusal of a stored password bound to another address (`secret-unbound`). */
function secretUnbound(err: unknown): boolean {
  const { code, details } = toErrorPayload(err);
  return code === 'AUTH_REQUIRED' && (details as { reason?: unknown } | undefined)?.reason === 'secret-unbound';
}

/**
 * A MySQL, PostgreSQL, SQLite or Redis connection: where it is, how it is reached (directly, through a
 * Teleport tunnel or a tunnel command, or for Redis a Grafana data source, behind "Access"), its credentials and whether it is
 * production. A pasted URL fills the form; host, user, database and file take `{{variables}}`.
 * The password is kept encrypted on this machine.
 */
@Component({
  selector: 'q-connection-tab',
  imports: [ApiVariables, Autofocus, Badge, Button, Checkbox, FormField, GrafanaAccessFields, Icon, Input, KindIcon, Label, Select, Spinner, TeleportAccessFields, VariableInput],
  templateUrl: './connection-tab.html',
  host: { class: 'contents', '(keydown)': 'shortcut($event)' },
})
export class ConnectionTab implements TabComponent {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly tabs = inject(TabsState);
  private readonly toasts = inject(Toasts);
  private readonly contextMenu = inject(ContextMenu);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected readonly icons = { ChevronDown, ChevronRight, FolderOpen, Link2, PlugZap, Save };
  protected readonly kinds = DbKindSchema.options;
  protected readonly kindLabels = DB_KIND_LABELS;
  /** Grafana data sources only reach Redis. */
  protected readonly accessTypes = computed(() => (Object.keys(ACCESS_LABELS) as AccessType[]).filter((t) => t !== 'grafana' || this.connection().kind === 'redis'));
  protected readonly accessLabels = ACCESS_LABELS;
  private readonly tabKey = computed(() => String(this.tab().data?.['id'] ?? ''));
  /** A draft tab (`new-<kind>`) until the connection is first saved. */
  protected readonly isNew = computed(() => this.tabKey().startsWith('new-'));
  private readonly stored = resource({
    params: () => (this.isNew() ? undefined : { id: this.tabKey() }),
    loader: ({ params }) => this.host.invoke<DbConnectionSummary>('db.connection.get', params),
  });
  protected readonly loadError = computed(() => (this.stored.status() === 'error' ? toErrorPayload(this.stored.error()).message : null));
  protected readonly loaded = linkedSignal<boolean, boolean>({ source: () => this.isNew() || this.stored.hasValue(), computation: (ok, previous) => ok || (previous?.value ?? false) });
  private readonly saved = computed<DbConnection | null>(() => {
    if (!this.stored.hasValue()) return null;
    const { hasPassword: _hasPassword, ...conn } = this.stored.value();
    return conn;
  });
  /** What the fields edit: the stored connection, or a new one of the tab's kind. */
  protected readonly connection = linkedSignal<DbConnection | null, DbConnection>({
    source: () => (this.isNew() ? null : this.saved()),
    computation: (saved, previous) =>
      saved ?? previous?.value ?? newDbConnection(untracked(() => DbKindSchema.safeParse(this.tab().data?.['kind']).data ?? 'mysql'), { name: '' }),
  });
  /** The CA file is not used while any certificate is accepted, which wins over it. */
  protected readonly connectionForm = form(this.connection, (c) => disabled(c.sslCa, ({ valueOf }) => valueOf(c.sslInsecure)));
  protected readonly hasPassword = linkedSignal(() => (this.stored.hasValue() ? this.stored.value().hasPassword : false));
  /** The password typed here; it is sent when saving and never shown again. */
  protected readonly secret = signal({ password: '', clearPassword: false });
  protected readonly secretForm = form(this.secret, (p) => disabled(p.password, ({ valueOf }) => valueOf(p.clearPassword)));
  protected readonly testing = signal(false);
  protected readonly testResult = signal<{ ok: boolean; message: string } | null>(null);
  protected readonly listingDatabases = signal(false);
  protected readonly databasesError = signal<string | null>(null);
  /** The URL box at the top; it empties itself once it filled the form. */
  protected readonly url = signal('');
  /** The Access section is folded while the connection is direct. */
  protected readonly accessOpen = linkedSignal<DbConnection | null, boolean>({ source: this.saved, computation: (saved, previous) => (saved ? saved.access.type !== 'direct' : (previous?.value ?? false)) });
  /** Opened by a link: the section stays folded until the user opens it, since its fields ask Grafana or Teleport. */
  protected readonly accessShown = computed(() => this.accessOpen() && !this.tab().held);
  protected readonly dirty = computed(() => {
    if (!this.loaded()) return false;
    if (this.isNew()) return true;
    const { password, clearPassword } = this.secret();
    return JSON.stringify(this.connection()) !== JSON.stringify(this.saved()) || password !== '' || clearPassword;
  });
  protected readonly teleportAccess = computed(() => {
    const access = this.connection().access;
    return access.type === 'teleport' ? access : null;
  });
  protected readonly grafanaAccess = computed(() => {
    const access = this.connection().access;
    return access.type === 'grafana' ? access : null;
  });
  protected readonly commandAccess = computed(() => {
    const access = this.connection().access;
    return access.type === 'command' ? access : null;
  });
  protected readonly accessSummary = computed(() => {
    const access = this.connection().access;
    if (access.type === 'teleport') return `Teleport tunnel: ${access.database || 'pick a database'} as ${access.dbUser || '…'}`;
    if (access.type === 'command') return `Tunnel command: ${access.command || '…'}`;
    if (access.type === 'grafana') return grafanaAccessTitle(access);
    return 'Direct';
  });
  /**
   * The TLS settings a stored password is bound to changed since the save (accepting any certificate, the CA file, the
   * server name of a command tunnel), with a password stored and none typed: the stored one would not be sent, so the
   * form says to enter it again before Test or Save runs into it.
   */
  protected readonly passwordAgain = computed(() => {
    const saved = this.saved();
    const conn = this.connection();
    const { password, clearPassword } = this.secret();
    if (this.isNew() || !saved || !this.hasPassword() || clearPassword || password) return false;
    // Only where the form shows a password to enter: SQLite and Grafana use none, and Teleport's is not asked for here.
    const asksPassword = (c: DbConnection) => c.kind !== 'sqlite' && (c.access.type === 'direct' || c.access.type === 'command');
    if (!asksPassword(conn) || !asksPassword(saved)) return false;
    // A tunnel's server name only compares between two tunnels: a change of access says so by itself.
    const bothTunnels = saved.access.type === 'command' && conn.access.type === 'command';
    const serverName = (c: DbConnection) => (c.ssl ? c.host.trim().toLowerCase() : '');
    return (
      saved.ssl !== conn.ssl ||
      dbAcceptsAnyCertificate(saved) !== dbAcceptsAnyCertificate(conn) ||
      dbExtraCaPath(saved) !== dbExtraCaPath(conn) ||
      (bothTunnels && serverName(saved) !== serverName(conn))
    );
  });
  protected readonly passwordAgainText = PASSWORD_AGAIN;
  protected readonly portPlaceholder = computed(() => String(defaultPort(this.connection().kind)));
  protected readonly passwordPlaceholder = computed(() => (this.hasPassword() && !this.secret().clearPassword ? '•••••••• (stored, leave blank to keep)' : 'optional'));
  protected readonly portSyntax = '{port}';
  protected readonly urlPlaceholder = computed(() => {
    switch (this.connection().kind) {
      case 'postgres':
        return 'Paste a URL to fill the form: postgres://user:password@host:5432/db?sslmode=require';
      case 'redis':
        return 'Paste a URL to fill the form: redis://:password@host:6379/0';
      case 'sqlite':
        return 'Paste a path to fill the form: data/app.db';
      default:
        return 'Paste a URL to fill the form: mysql://user:password@host:3306/db';
    }
  });

  constructor() {
    effect(() => {
      const dirty = this.dirty();
      const tab = this.tab();
      if (tab.dirty !== dirty) untracked(() => this.tabs.updateTab(this.scope(), tab.id, { dirty }));
    });
    // A draft opened "from URL" starts filled in; the URL leaves the tab data once used.
    effect(() => {
      const tab = this.tab();
      const url = tab.data?.['url'];
      if (!this.isNew() || typeof url !== 'string' || !url) return;
      untracked(() => {
        this.applyUrl(url, false);
        const { url: _url, ...data } = tab.data ?? {};
        this.tabs.updateTab(this.scope(), tab.id, { data });
      });
    });
  }

  protected shortcut(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void this.save();
    }
  }

  protected toggleAccess(): void {
    this.accessOpen.set(!this.accessShown());
    if (this.tab().held) this.tabs.updateTab(this.scope(), this.tab().id, { held: false });
  }

  protected patch(patch: Partial<DbConnection>): void {
    this.connection.update((conn) => ({ ...conn, ...patch }));
  }

  protected switchKind(event: Event): void {
    const kind = (event.target as HTMLSelectElement).value as DbKind;
    if (kind === this.connection().kind) return;
    // SQLite has no TLS: its options are hidden there, so none stays set unseen.
    this.patch({ kind, port: 0, ...(kind !== 'redis' && this.connection().access.type === 'grafana' ? { access: { type: 'direct' as const } } : {}), ...(kind === 'sqlite' ? { ssl: false, sslInsecure: false, sslCa: '' } : {}) });
    // A draft keeps its kind when the workspace is restored.
    if (this.isNew()) this.tabs.updateTab(this.scope(), this.tab().id, { data: { ...this.tab().data, kind } });
  }

  protected switchAccess(event: Event): void {
    const type = (event.target as HTMLSelectElement).value as AccessType;
    const conn = this.connection();
    if (type === conn.access.type) return;
    if (type === 'direct') this.patch({ access: { type: 'direct' } });
    // Teleport's local leg is plain and Grafana dials nothing: the TLS options are hidden there, so none stays ticked unseen.
    else if (type === 'teleport') this.patch({ access: { type: 'teleport', proxy: '', database: '', dbUser: conn.user }, host: '127.0.0.1', port: 0, user: conn.kind === 'redis' ? '' : conn.user, sslInsecure: false, sslCa: '' });
    else if (type === 'grafana') this.patch({ access: { type: 'grafana', grafanaUrl: '', datasourceUid: '', datasourceName: '' }, dbIndex: 0, ssl: false, sslInsecure: false, sslCa: '' });
    // The host is kept: with TLS it is the server's name the certificate is checked against (the tunnel is dialled on 127.0.0.1).
    else this.patch({ access: { type: 'command', command: '' }, port: 0 });
  }

  protected setGrafanaAccess(access: GrafanaAccess): void {
    const conn = this.connection();
    // A connection still named after its old data source (or not named) takes the new one's name.
    const previous = conn.access.type === 'grafana' ? conn.access.datasourceName : '';
    const rename = access.datasourceName && (!conn.name.trim() || conn.name === previous);
    this.patch({ access, ...(rename ? { name: access.datasourceName } : {}) });
  }

  protected setTeleportAccess(access: TeleportAccess): void {
    this.patch({ access, user: this.connection().kind === 'redis' ? '' : access.dbUser });
  }

  protected setCommand(event: Event): void {
    this.patch({ access: { type: 'command', command: (event.target as HTMLInputElement).value } });
  }

  /** Turning TLS off also clears "Accept any certificate", which only means something with TLS and is hidden without it. */
  protected setSsl(event: Event): void {
    const ssl = (event.target as HTMLInputElement).checked;
    this.patch({ ssl, ...(ssl ? {} : { sslInsecure: false }) });
  }

  protected setPort(event: Event): void {
    this.patch({ port: Number((event.target as HTMLInputElement).value) || 0 });
  }

  protected setDbIndex(event: Event): void {
    this.patch({ dbIndex: Math.max(0, Number((event.target as HTMLInputElement).value) || 0) });
  }

  protected urlTyped(event: Event): void {
    const text = (event.target as HTMLInputElement).value;
    this.url.set(text);
    if (parseConnectionUrl(text)) this.applyUrl(text, true);
  }

  protected urlEntered(): void {
    const text = this.url();
    if (!text.trim()) return;
    if (!this.applyUrl(text, true)) this.toasts.notify('Not a database URL: expected mysql://, postgres://, redis:// or a SQLite file', 'error');
  }

  /** Fill the form from a URL; the password goes to the secret box. True when the text was one. */
  private applyUrl(text: string, announce: boolean): boolean {
    const parsed = parseConnectionUrl(text);
    if (!parsed) return false;
    const conn = this.connection();
    const { kind, name, ...fields } = parsed.connection;
    this.patch({ ...fields, kind, name: conn.name.trim() ? conn.name : (name ?? conn.name), access: { type: 'direct' } });
    if (parsed.password) this.secret.update((s) => ({ ...s, password: parsed.password ?? '', clearPassword: false }));
    if (this.isNew() && kind !== conn.kind) this.tabs.updateTab(this.scope(), this.tab().id, { data: { ...this.tab().data, kind } });
    this.url.set('');
    if (announce) this.toasts.notify(`Filled from the ${DB_KIND_LABELS[kind]} URL${parsed.password ? ', password included' : ''}`, 'success');
    return true;
  }

  /** Pick the CA file: relative to the project when it is inside it, so the committed connection works for everyone. */
  protected async browseCa(): Promise<void> {
    const workspacePath = untracked(this.app.activeWorkspace)?.path ?? '';
    const { path } = await this.host.invoke<{ path: string | null }>(
      'app.pickFile',
      {
        title: 'Choose the CA certificates (PEM)',
        defaultPath: workspacePath || undefined,
        filters: [
          { name: 'PEM certificates', extensions: ['pem', 'crt', 'cer', 'ca-bundle'] },
          { name: 'All files', extensions: ['*'] },
        ],
      },
      null,
    );
    if (path) this.patch({ sslCa: relativeToWorkspace(path, workspacePath) });
  }

  protected async browseFile(): Promise<void> {
    const workspacePath = untracked(this.app.activeWorkspace)?.path ?? '';
    const { path } = await this.host.invoke<{ path: string | null }>(
      'app.pickFile',
      {
        title: 'Choose SQLite database',
        defaultPath: workspacePath || undefined,
        filters: [
          { name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
          { name: 'All files', extensions: ['*'] },
        ],
      },
      null,
    );
    if (path) this.patch({ file: relativeToWorkspace(path, workspacePath) });
  }

  protected async save(): Promise<void> {
    const conn = this.connection();
    const { password, clearPassword } = this.secret();
    // The stored password would stay bound to the old settings and never be sent: say so now, not on the next connect.
    if (this.passwordAgain()) {
      this.toasts.notify(`${PASSWORD_AGAIN} to save them (or tick Remove stored password).`, 'error');
      return;
    }
    try {
      const name = conn.name.trim() || defaultName(conn);
      const stored = await this.host.invoke<DbConnectionSummary>('db.connection.save', {
        connection: { ...conn, name, ...(this.isNew() ? { id: undefined } : {}) },
        password: password || undefined,
        clearPassword: clearPassword || undefined,
      });
      this.stored.set(stored);
      const { hasPassword, ...saved } = stored;
      this.connection.set(saved);
      this.hasPassword.set(hasPassword);
      this.secret.set({ password: '', clearPassword: false });
      this.tabs.updateTab(this.scope(), this.tab().id, { title: saved.name, data: { id: saved.id } });
      this.toasts.notify('Connection saved', 'success');
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /**
   * The databases on the server, as a menu under the button. It only connects when asked: dialling on every keystroke
   * would send the stored password to each half-typed host and start tunnels.
   */
  protected async listDatabases(event: MouseEvent): Promise<void> {
    if (this.listingDatabases()) return;
    const conn = this.connection();
    const { password, clearPassword } = this.secret();
    const button = event.currentTarget as HTMLElement;
    this.listingDatabases.set(true);
    this.databasesError.set(null);
    try {
      const names = await this.host.invoke<string[]>('db.connection.databases', {
        connection: this.isNew() ? { ...conn, id: undefined } : conn,
        password: password || (clearPassword ? '' : undefined),
      });
      if (!names.length) {
        this.databasesError.set('The server lists no databases for this user.');
        return;
      }
      // The answer can take as long as a connection timeout: by then this tab may be closed or behind another.
      if (!button.offsetParent) return;
      const { left, bottom } = button.getBoundingClientRect();
      const at = new MouseEvent('click', { clientX: left, clientY: bottom + 4 });
      const current = this.connection().database;
      this.contextMenu.open(at, names.map((name) => ({ label: name, checked: name === current, testId: 'db-database-option', select: () => this.patch({ database: name }) })));
    } catch (err) {
      this.databasesError.set(this.passwordAgain() && secretUnbound(err) ? `${PASSWORD_AGAIN} to list the databases.` : toErrorPayload(err).message);
    } finally {
      this.listingDatabases.set(false);
    }
  }

  protected async test(): Promise<void> {
    if (this.testing()) return;
    const conn = this.connection();
    const { password, clearPassword } = this.secret();
    this.testing.set(true);
    this.testResult.set(null);
    try {
      const result = await this.host.invoke<DbConnectionTest>('db.connection.test', {
        connection: this.isNew() ? { ...conn, id: undefined } : conn,
        password: password || (clearPassword ? '' : undefined),
      });
      this.testResult.set({ ok: true, message: `Connected to ${result.serverVersion} in ${result.latencyMs} ms` });
    } catch (err) {
      this.testResult.set({ ok: false, message: this.passwordAgain() && secretUnbound(err) ? `${PASSWORD_AGAIN} to test them.` : toErrorPayload(err).message });
    } finally {
      this.testing.set(false);
    }
  }
}
