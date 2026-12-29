import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { DEFAULT_DNS_TYPES, DNS_RECORD_TYPES, toErrorPayload, writeLinkValues, type DnsRecordType } from '@quiver/core';
import { Button, Checkbox, CodeEditor, HostBridge, Select, injectTabLink, linkText, tabSignal, tabText, type LinkParams, type Tab, type TabComponent } from '@quiver/ui';
import { DnsLookup } from './dns-lookup';
import { NetScan } from './net-scan';
import { QrOutput, type QrResult } from './qr-output';
import { RandomString } from './random-string';
import { SCAN_PORTS_TEXT, TOOLS, changedForm, changedOptions, coerce, type ToolOption, type ToolSummary } from './tools';

type OptionValue = string | boolean | number;

/** One converter: the input on the left, the output on the right, options in the header. */
@Component({
  selector: 'q-tool-tab',
  imports: [Button, Checkbox, CodeEditor, DnsLookup, NetScan, QrOutput, RandomString, Select],
  templateUrl: './tool-tab.html',
  host: { class: 'flex flex-col h-full min-h-0' },
})
export class ToolTab implements TabComponent {
  private readonly host = inject(HostBridge);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected readonly tool = computed(() => TOOLS.find((t) => t.id === this.tab().data?.['id']));
  protected readonly input = tabSignal(this.tab, tabText('input'));
  protected readonly second = signal('');
  protected readonly options = tabSignal<Record<string, OptionValue>>(this.tab, (data) => ({
    ...Object.fromEntries((TOOLS.find((t) => t.id === data['id'])?.options ?? []).map((o) => [o.key, o.default])),
    ...(data['options'] as Record<string, OptionValue> | undefined),
  }));
  /** The forms of the tools that have a view of their own. */
  protected readonly dns = tabSignal(this.tab, (data) => ({ name: linkText(data['input']) ?? '', server: linkText(this.given(data)['server']) ?? '' }));
  protected readonly dnsTypes = tabSignal<DnsRecordType[]>(this.tab, (data) => {
    // Empty is a choice: none of them.
    const asked = this.given(data)['types'];
    return typeof asked === 'string' ? DNS_RECORD_TYPES.filter((t) => asked.split(',').includes(t)) : [...DEFAULT_DNS_TYPES];
  });
  /** An empty box of ports is a choice too: only ping. */
  protected readonly scan = tabSignal(this.tab, (data) => {
    const ports = this.given(data)['ports'];
    return { target: linkText(data['input']) ?? '', ports: typeof ports === 'string' ? ports : SCAN_PORTS_TEXT };
  });
  protected readonly output = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly summary = signal<ToolSummary | null>(null);
  protected readonly running = signal(false);
  /** The last result, for tools whose output is drawn rather than shown as text. */
  protected readonly result = signal<Record<string, unknown> | null>(null);
  protected readonly outputLanguage = computed(() => {
    const output = this.output();
    return this.tool()?.outputLanguage ?? (output.startsWith('{') || output.startsWith('[') ? 'json' : 'text');
  });

  constructor() {
    injectTabLink(this.tab, () => this.link());
    // Live tools run shortly after every change to the inputs or the options.
    effect((onCleanup) => {
      this.input();
      this.second();
      this.options();
      if (!untracked(this.tool)?.live) return;
      const timer = setTimeout(() => void this.run(), 150);
      onCleanup(() => clearTimeout(timer));
    });
  }

  private given(data: Record<string, unknown>): Record<string, unknown> {
    return (data['options'] ?? {}) as Record<string, unknown>;
  }

  /** What the tool is filled in with. A token and a key stay out of it, and so does what is generated. */
  private link(): LinkParams {
    const tool = this.tool();
    if (tool?.render === 'dns') {
      const { name, server } = this.dns();
      return { input: name.trim(), options: writeLinkValues(changedForm({ server, types: DNS_RECORD_TYPES.filter((t) => this.dnsTypes().includes(t)).join(',') })) };
    }
    if (tool?.render === 'netscan') {
      const { target, ports } = this.scan();
      return { input: target.trim(), options: writeLinkValues(changedForm({ ports })) };
    }
    return tool ? { input: tool.inputKey && tool.inputKey !== 'token' ? this.input() : undefined, options: writeLinkValues(changedOptions(tool, this.options())) } : {};
  }

  protected asQr(result: Record<string, unknown>): QrResult {
    return result as unknown as QrResult;
  }

  protected optionNumber(key: string): number {
    return Number(this.options()[key]);
  }

  protected setOption(option: ToolOption, value: OptionValue): void {
    this.options.update((options) => ({ ...options, [option.key]: value }));
  }

  protected isOn(option: ToolOption): boolean {
    return Boolean(this.options()[option.key]);
  }

  protected valueOf(option: ToolOption): string {
    return String(this.options()[option.key]);
  }

  protected number(event: Event): number {
    return Number((event.target as HTMLInputElement).value);
  }

  protected checked(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  protected text(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement).value;
  }

  protected async run(): Promise<void> {
    const tool = this.tool();
    if (!tool) return;
    const input = this.input();
    if (tool.inputKey && !input.trim()) {
      this.output.set('');
      this.error.set(null);
      this.summary.set(null);
      this.result.set(null);
      return;
    }
    const second = tool.secondInput && this.second().trim() ? tool.secondInput : null;
    this.running.set(true);
    try {
      const payload: Record<string, unknown> = { ...coerce(this.options(), tool.options ?? []) };
      if (tool.inputKey) payload[tool.inputKey] = input;
      if (second) payload[second.key] = this.second();
      const result = await this.host.invoke<{ text?: string } | Record<string, unknown>>(second?.commandId ?? tool.commandId, payload, null);
      this.output.set(typeof result === 'object' && result && 'text' in result && typeof result.text === 'string' ? result.text : JSON.stringify(result, null, 2));
      this.summary.set(tool.summary && typeof result === 'object' && result ? tool.summary(result as Record<string, unknown>) : null);
      this.result.set(typeof result === 'object' && result ? (result as Record<string, unknown>) : null);
      this.error.set(null);
    } catch (err) {
      this.error.set(toErrorPayload(err).message);
      this.summary.set(null);
      this.result.set(null);
    } finally {
      this.running.set(false);
    }
  }
}
