import { Component, computed, inject, linkedSignal, resource, signal } from '@angular/core';
import { FormField, form } from '@angular/forms/signals';
import { toErrorPayload, type ConnectionCopyResult } from '@quiver/core';
import { Autofocus } from '../controls/autofocus';
import { Button } from '../controls/button';
import { Checkbox, Label, Select } from '../controls/native-controls';
import { Spinner } from '../controls/spinner';
import { HostBridge } from '../host/host-bridge';
import { Toasts } from '../toasts/toasts';
import { CopyConnection } from './copy-connection';

/**
 * Copies a saved connection into another open workspace: which one, what to check there, and whether the stored
 * password, API key or token goes along (off until ticked, with the address it would be used for). What it shows
 * comes from the host's preview of the same command, which never sends the secret. Mount once in the shell.
 */
@Component({
  selector: 'q-copy-connection-dialog',
  imports: [Autofocus, Button, Checkbox, FormField, Label, Select, Spinner],
  templateUrl: './copy-connection-dialog.html',
  host: { class: 'contents', '(document:keydown.escape)': 'close()' },
})
export class CopyConnectionDialog {
  private readonly copier = inject(CopyConnection);
  private readonly host = inject(HostBridge);
  private readonly toasts = inject(Toasts);

  protected readonly request = this.copier.request;
  protected readonly targets = this.copier.targets;
  /** The workspace picked, the first of the others for each new dialog. */
  protected readonly target = linkedSignal<{ workspaceId: string }>(() => {
    this.request();
    return { workspaceId: this.targets()[0]?.id ?? '' };
  });
  protected readonly targetForm = form(this.target);
  protected readonly workspace = computed(() => this.targets().find((w) => w.id === this.target().workspaceId));
  protected readonly busy = signal(false);
  protected readonly failure = linkedSignal<string | null>(() => {
    this.request();
    this.target();
    return null;
  });

  private readonly loaded = resource({
    params: () => {
      const request = this.request();
      const workspace = this.workspace();
      return request && workspace ? { request, workspaceId: workspace.id } : undefined;
    },
    loader: ({ params: { request, workspaceId } }) => this.host.invoke<ConnectionCopyResult>(request.command, { id: request.id, workspaceId, preview: true }, request.workspaceId),
  });
  protected readonly preview = computed(() => (this.loaded.hasValue() ? this.loaded.value() : undefined));
  protected readonly error = computed(() => this.failure() ?? (this.loaded.error() ? toErrorPayload(this.loaded.error()).message : null));
  /** Asked again whenever the address may be another one: a tick is for the workspace and address on screen. */
  protected readonly secret = linkedSignal<{ copy: boolean }>(() => {
    this.preview();
    this.target();
    return { copy: false };
  });
  protected readonly secretForm = form(this.secret);

  protected close(): void {
    if (!this.busy()) this.copier.close();
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const request = this.request();
    const preview = this.preview();
    if (!request || !preview || this.busy()) return;
    const copySecret = preview.secret.state === 'available' && this.secret().copy;
    this.busy.set(true);
    try {
      const result = await this.host.invoke<ConnectionCopyResult>(
        request.command,
        { id: request.id, workspaceId: preview.workspace.id, copySecret, ...(copySecret && preview.secret.address !== null ? { secretAddress: preview.secret.address } : {}) },
        request.workspaceId,
      );
      this.copier.close();
      this.toasts.notify(`Copied "${request.name}" to ${result.workspace.name}${result.name === request.name ? '' : ` as "${result.name}"`}`, 'success');
      if (copySecret && result.secret.state !== 'copied') this.toasts.notify(`${result.secret.reason ?? `The ${result.secret.what} was not copied.`} Enter it in ${result.workspace.name}.`, 'error');
    } catch (err) {
      // The address may have changed since the preview: show it as it is now.
      this.loaded.reload();
      this.failure.set(toErrorPayload(err).message);
    } finally {
      this.busy.set(false);
    }
  }
}
