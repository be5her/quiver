import { Component, computed, inject, input, viewChild } from '@angular/core';
import { dbDataCollection, qualifiedName, type DbColumn, type DbForeignKey, type DbTableDetail, type SqlKind } from '@quiver/core';
import { Badge, Button, CodeEditor, HeldNotice, Segment, Segmented, Spinner, injectTabLink, invokeResource, tabChoice, tabSignal, tabText, type SQLNamespace, type Tab, type TabComponent } from '@quiver/ui';
import { Terminal } from 'lucide';
import { DbActions, type DbConnectionRow } from './db-actions';
import { DbError } from './db-error';
import { TABLE_VIEWS, tabDatabase } from './db-format';
import { KindIcon } from './kind-icon';
import type { GridSort } from './result-grid';
import { TableDataView } from './table-data-view';

/** Column completions for the WHERE filter; names that are not plain identifiers are inserted quoted. */
function filterSchema(table: string, columns: DbColumn[] | undefined, kind: SqlKind): SQLNamespace | undefined {
  if (!columns) return undefined;
  const quote = kind === 'mysql' ? '`' : '"';
  return {
    [table]: columns.map((c) => ({
      label: c.name,
      type: 'property',
      detail: c.type,
      apply: /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.name) ? undefined : `${quote}${c.name.replace(new RegExp(quote, 'g'), quote + quote)}${quote}`,
    })),
  };
}

/** A table: its rows, or its columns, keys, indexes and definition. */
@Component({
  selector: 'q-table-tab',
  imports: [Badge, Button, CodeEditor, DbError, HeldNotice, KindIcon, Segment, Segmented, Spinner, TableDataView],
  templateUrl: './table-tab.html',
  host: { class: 'flex flex-col h-full min-h-0' },
})
export class TableTab implements TabComponent {
  private readonly db = inject(DbActions);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected readonly queryIcon = Terminal;
  protected readonly connectionId = computed(() => String(this.tab().data?.['connectionId'] ?? ''));
  protected readonly table = computed(() => String(this.tab().data?.['table'] ?? ''));
  protected readonly database = computed(() => {
    const database = this.tab().data?.['database'];
    return typeof database === 'string' ? database : null;
  });
  /** A filter handed in by foreign-key navigation; `whereAt` makes the same text apply again. */
  protected readonly where = computed(() => {
    const where = this.tab().data?.['where'];
    return typeof where === 'string' ? where : null;
  });
  protected readonly whereAt = computed(() => Number(this.tab().data?.['whereAt'] ?? 0));
  protected readonly view = tabSignal(this.tab, tabChoice('view', TABLE_VIEWS, 'data'));
  /** The order a link asked for. */
  protected readonly sort = computed<GridSort | null>(
    () => {
      const data = this.tab().data ?? {};
      const column = tabText('sort')(data);
      return column ? { column, direction: data['order'] === 'desc' ? 'desc' : 'asc' } : null;
    },
    { equal: (a, b) => a?.column === b?.column && a?.direction === b?.direction },
  );
  private readonly rows = viewChild(TableDataView);
  /** Opened by a link and not loaded yet: nothing here connects. */
  protected readonly held = computed(() => this.tab().held === true);
  // The columns feed the Structure view, the WHERE filter's autocompletion and the grid's keys.
  protected readonly detail = invokeResource<DbTableDetail>('db.schema.table', () => ({ connectionId: this.connectionId(), table: this.table(), database: this.database() }), {
    refreshOn: () => [dbDataCollection(this.connectionId())],
    enabled: () => !this.held(),
  });
  private readonly connections = invokeResource<DbConnectionRow[]>('db.connection.list', () => ({}), { refreshOn: ['db-connections'] });
  protected readonly connection = computed(() => this.connections.value()?.find((c) => c.id === this.connectionId()) ?? null);
  protected readonly kind = computed<SqlKind>(() => {
    const kind = this.connection()?.kind;
    return kind && kind !== 'redis' ? kind : 'mysql';
  });
  protected readonly schema = computed(() => filterSchema(this.table(), this.detail.value()?.columns, this.kind()));

  constructor() {
    // The filter and the order as applied; the structure shows without them.
    injectTabLink(this.tab, () => {
      const rows = this.rows();
      if (this.view() === 'structure') return { view: 'structure', where: undefined, sort: undefined, order: undefined };
      if (!rows) return { view: undefined };
      const sort = rows.sort();
      return { view: undefined, where: rows.applied(), sort: sort?.column, order: sort?.direction === 'desc' ? 'desc' : undefined };
    });
  }

  protected openQuery(): void {
    const table = this.table();
    const database = this.database();
    // A SQLite script has no default database: a table of another one than main is named with it. The name may come from
    // a link, so it is always quoted, and the query waits for the user as long as this tab does.
    const attached = this.kind() === 'sqlite' && database;
    this.db.openQueryTab({ connectionId: this.connectionId(), database: attached ? null : database, text: `SELECT * FROM ${qualifiedName(this.kind(), table, attached ? database : null)} LIMIT 100;`, title: table, held: this.held() });
  }

  /** Open the table on the other side of a key. */
  protected openKeyTable(key: DbForeignKey, side: 'table' | 'refTable'): void {
    const table = side === 'table' ? key.table : key.refTable;
    const database = side === 'table' ? key.database : key.refDatabase;
    this.db.openTableTab(this.connectionId(), table, tabDatabase(this.kind(), database));
  }
}
