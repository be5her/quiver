import { Service, inject, untracked } from '@angular/core';
import { ENV_SECRET_FORMAT_EXTENSIONS, ENV_SECRET_FORMAT_LABELS, QuiverError, type EnvSecretFormat, type EnvSecretSet, type EnvSecretSetSummary } from '@quiver/core';
import { AppState, Dialogs, HostBridge, TabsState, Toasts } from '@quiver/ui';

/** What the values are tied to, said wherever sets are made or shown. */
export const SECRETS_NOT_A_BACKUP =
  'Values are encrypted for this machine and your OS account. If either is lost, or .quiver/local is deleted, they cannot be recovered: this is not a backup.';

interface ImportOutcome {
  set: EnvSecretSet;
  created: boolean;
  added: string[];
  replaced: string[];
  invalidLines: number[];
  path: string | null;
  notice: string | null;
}

interface ExportOutcome {
  keys: number;
  path: string | null;
  text: string | null;
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
const reasonOf = (err: unknown) => (err instanceof QuiverError ? ((err.details as { reason?: string } | undefined)?.reason ?? null) : null);

/** Opens, creates, fills, exports and deletes secret sets. Plain values pass through here on their way to the clipboard or the host and are kept nowhere. */
@Service()
export class EnvSecretsActions {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly tabs = inject(TabsState);
  private readonly dialogs = inject(Dialogs);
  private readonly toasts = inject(Toasts);

  openSet(set: { id: string; name: string }): void {
    this.tabs.openTab(untracked(this.app.scope), { type: 'env.secrets', title: set.name, data: { id: set.id } }, { singletonKey: `env.secrets:${set.id}` });
  }

  async createSet(): Promise<void> {
    const name = await this.dialogs.prompt({ title: 'New secret set', label: 'Name', placeholder: 'Production', confirmLabel: 'Create' });
    if (!name?.trim()) return;
    try {
      this.openSet(await this.host.invoke<EnvSecretSet>('env.secrets.create', { name: name.trim() }));
    } catch (err) {
      this.toasts.error(err);
    }
  }

  async renameSet(set: { id: string; name: string }): Promise<void> {
    const name = await this.dialogs.prompt({ title: `Rename "${set.name}"`, label: 'Name', defaultValue: set.name, confirmLabel: 'Rename' });
    if (!name?.trim() || name.trim() === set.name) return;
    try {
      await this.host.invoke('env.secrets.update', { id: set.id, name: name.trim() });
    } catch (err) {
      this.toasts.error(err);
    }
  }

  async editNote(set: EnvSecretSet): Promise<void> {
    if (!set.noteReadable) {
      const message = 'It was not encrypted on this machine for this set. It stays stored until you replace it, and cannot be brought back after that.';
      if (!(await this.dialogs.confirm({ title: `Replace the unreadable note of "${set.name}"?`, message, danger: true, confirmLabel: 'Replace' }))) return;
    }
    const secretNote = await this.dialogs.prompt({ title: `Note of "${set.name}"`, label: 'Encrypted like the values', defaultValue: set.note ?? '', multiline: true, confirmLabel: 'Save' });
    if (secretNote === null || (set.noteReadable && secretNote.trim() === (set.note ?? ''))) return;
    try {
      await this.host.invoke('env.secrets.update', { id: set.id, secretNote, replaceUnreadableNote: !set.noteReadable });
    } catch (err) {
      this.toasts.error(err);
    }
  }

  async deleteSet(set: { id: string; name: string; keys: number }): Promise<void> {
    const message = `${count(set.keys, 'value')} will be deleted from this machine. There is no backup: they cannot be brought back.`;
    if (!(await this.dialogs.confirm({ title: `Delete secret set "${set.name}"?`, message, danger: true, confirmLabel: 'Delete' }))) return;
    try {
      await this.host.invoke('env.secrets.delete', { id: set.id });
      this.tabs.closeWhere(untracked(this.app.scope), (t) => t.type === 'env.secrets' && t.data?.['id'] === set.id);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** From the tab of an env file: into a set, existing or new, picked by name. */
  async importFileByName(file: { path: string; name: string; profile: string | null }): Promise<void> {
    let sets: EnvSecretSetSummary[];
    try {
      sets = await this.host.invoke<EnvSecretSetSummary[]>('env.secrets.list', {});
    } catch (err) {
      this.toasts.error(err);
      return;
    }
    const name = await this.dialogs.prompt({
      title: `Import ${file.path} into a secret set`,
      label: sets.length ? `Set name, new or one of: ${sets.map((s) => s.name).join(', ')}` : 'Name of the new set',
      defaultValue: file.profile ?? file.name,
      confirmLabel: 'Import',
    });
    if (name?.trim()) await this.import({ name: name.trim(), path: file.path }, true);
  }

  importFile(id: string, path: string): Promise<void> {
    return this.import({ id, path }, false);
  }

  async importText(id: string): Promise<void> {
    const secretText = await this.dialogs.prompt({
      title: 'Paste values to import',
      label: 'KEY=value lines, or a flat JSON object',
      placeholder: 'API_KEY=…\nDB_PASSWORD=…',
      multiline: true,
      confirmLabel: 'Import',
    });
    if (secretText?.trim()) await this.import({ id, secretText }, false);
  }

  private async import(input: { id?: string; name?: string; path?: string; secretText?: string }, open: boolean): Promise<void> {
    try {
      const out = await this.host.invoke<ImportOutcome>('env.secrets.import', input).catch(async (err: unknown) => {
        if (reasonOf(err) !== 'keys-exist') throw err;
        const { keys, set } = (err as QuiverError).details as { keys: string[]; set: string };
        const replace = await this.dialogs.confirm({
          title: `Replace ${count(keys.length, 'stored value')} of "${set}"?`,
          message: `The set already has ${keys.join(', ')}. The values stored now cannot be brought back.`,
          danger: true,
          confirmLabel: 'Replace',
        });
        return replace ? this.host.invoke<ImportOutcome>('env.secrets.import', { ...input, overwrite: true }) : null;
      });
      if (!out) return;
      if (open) this.openSet(out.set);
      const done = `${count(out.added.length, 'key')} added, ${out.replaced.length} replaced.`;
      const skipped = out.invalidLines.length ? `Skipped, not KEY=value: line ${out.invalidLines.join(', ')}.` : '';
      if (out.notice || skipped) await this.dialogs.notice({ title: `Imported into "${out.set.name}"`, message: [done, skipped, out.notice].filter(Boolean).join('\n\n') });
      else this.toasts.notify(`Imported into "${out.set.name}": ${done}`, 'success');
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** One value to the clipboard, without showing it. */
  async copyValue(id: string, key: string): Promise<void> {
    try {
      const [pair] = await this.host.invoke<{ value: string }[]>('env.secrets.reveal', { id, keys: [key] });
      this.toasts.copy(pair.value, `Copied ${key}`);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  async copyExport(id: string, format: EnvSecretFormat): Promise<void> {
    try {
      const out = await this.host.invoke<ExportOutcome>('env.secrets.export', { id, format });
      this.toasts.copy(out.text ?? '', `Copied ${count(out.keys, 'value')} as ${ENV_SECRET_FORMAT_LABELS[format]}, in plain text`);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** To a file picked in the save dialog, which starts outside the project; a file inside it, or in another repository that would commit it, is written only after a warning. */
  async saveExport(id: string, format: EnvSecretFormat): Promise<void> {
    try {
      const { path: defaultPath } = await this.host.invoke<{ path: string }>('env.secrets.exportPath', { id, format });
      const filters = [{ name: ENV_SECRET_FORMAT_LABELS[format], extensions: [ENV_SECRET_FORMAT_EXTENSIONS[format]] }];
      const { path } = await this.host.invoke<{ path: string | null }>('app.pickSavePath', { title: 'Export secret values in plain text', defaultPath, filters }, null);
      if (!path) return;
      const input = { id, format, path };
      const out = await this.host.invoke<ExportOutcome>('env.secrets.export', input).catch(async (err: unknown) => {
        const reason = reasonOf(err);
        if (reason !== 'inside-project' && reason !== 'inside-repository') throw err;
        const inProject = reason === 'inside-project';
        if (!(await this.confirmInside((err as QuiverError).details as InsideRefusal, inProject))) return null;
        return this.host.invoke<ExportOutcome>('env.secrets.export', { ...input, [inProject ? 'insideProject' : 'insideRepository']: true });
      });
      if (out) this.toasts.notify(`${count(out.keys, 'value')} written in plain text to ${out.path}`, 'success');
    } catch (err) {
      this.toasts.error(err);
    }
  }

  private confirmInside({ path, tracked, covered }: InsideRefusal, inProject: boolean): Promise<boolean> {
    const readable = `Anything that reads the ${inProject ? 'project' : 'file'}, agents included, can read the values there.`;
    if (covered === true) {
      return this.dialogs.confirm({ title: 'Save inside the project?', message: `${path} is in the project folder. .gitignore covers it, so git leaves it out.\n\n${readable}`, confirmLabel: 'Save anyway' });
    }
    const git = tracked
      ? 'Git tracks this file: the values go into the next commit, and into the history of everyone who pulls it.'
      : covered === false
        ? '.gitignore does not cover this file: the next `git add .` commits the values.'
        : 'Quiver could not check whether git ignores this file, so it may end up in a commit.';
    const where = inProject ? 'the project folder' : 'a git repository outside the project';
    return this.dialogs.confirm({ title: tracked || covered === false ? 'These values could end up in git' : `Save inside ${inProject ? 'the project' : 'a git repository'}?`, message: `${path} is in ${where}. ${git}\n\n${readable}`, danger: true, confirmLabel: 'Save anyway' });
  }
}

interface InsideRefusal {
  path: string;
  tracked: boolean;
  /** Whether .gitignore covers the file; null when git cannot tell. */
  covered: boolean | null;
}
