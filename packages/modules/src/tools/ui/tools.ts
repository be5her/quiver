import { DEFAULT_DNS_TYPES, DEFAULT_SCAN_PORTS, DNS_RECORD_TYPES, parseDnsServer, parsePorts, parseScanTarget, relativeTime, toErrorPayload } from '@quiver/core';
import type { CodeLanguage } from '@quiver/ui';

export interface ToolOption {
  key: string;
  label: string;
  type: 'select' | 'boolean' | 'number' | 'text';
  choices?: { value: string; label: string }[];
  default: string | boolean | number;
  /** Number only: what the command takes. */
  range?: [min: number, max: number];
  /** Text only: shown while empty. An empty text option is left out of the call. */
  placeholder?: string;
}

export interface ToolSecondInput {
  /** Name of the field on `commandId`. */
  key: 'key';
  label: string;
  placeholder?: string;
  /** Runs instead of the tool's command while this input holds text. */
  commandId: string;
}

export interface ToolSummary {
  ok: boolean;
  text: string;
}

export interface ToolDescriptor {
  id: string;
  title: string;
  description: string;
  commandId: string;
  /** Name of the input field on the command. Omit for tools without input. */
  inputKey?: 'text' | 'token' | 'value';
  inputLanguage?: CodeLanguage;
  outputLanguage?: CodeLanguage;
  placeholder?: string;
  options?: ToolOption[];
  /** An optional second input under the first. */
  secondInput?: ToolSecondInput;
  /** A one-line verdict over the output, read from the command's result. */
  summary?: (result: Record<string, unknown>) => ToolSummary | null;
  /** Run on every keystroke instead of on demand. */
  live?: boolean;
  /**
   * How the tool is drawn: text in the input and output editors (the default); 'qr' draws the QR tool's symbol from its
   * result in place of the output editor; 'random', 'dns' and 'netscan' are views of their own in place of both editors.
   */
  render?: 'qr' | 'random' | 'dns' | 'netscan';
}

/** What a link says about a tool: its input, and its options by name. */
export interface ToolLink {
  input?: string;
  options?: Record<string, string>;
}

/** The tools whose view of its own has a form that a link can fill in: the option names it knows. */
const FORM_OPTIONS: Partial<Record<NonNullable<ToolDescriptor['render']>, readonly string[]>> = { dns: ['server', 'types'], netscan: ['ports'] };

/** The ports the network scanner starts with, as its box has them. */
export const SCAN_PORTS_TEXT = DEFAULT_SCAN_PORTS.join(', ');

/** What is wrong with the form a link fills in; an empty box of ports or types is a choice too. */
function formProblem(tool: ToolDescriptor, { input, options = {} }: ToolLink): string | null {
  const types = options['types']?.split(',').filter(Boolean) ?? [];
  const unknown = types.find((type) => !DNS_RECORD_TYPES.some((t) => t === type));
  if (unknown) return `there are no DNS records of type ${unknown}`;
  try {
    if (options['server']) parseDnsServer(options['server']);
    if (options['ports']) parsePorts(options['ports']);
    if (tool.render === 'netscan' && input?.trim()) parseScanTarget(input);
  } catch (err) {
    return toErrorPayload(err).message;
  }
  return null;
}

/** The options of a link as the tool's controls hold them, or what is wrong with the link. */
export function readToolLink(tool: ToolDescriptor, { input, options = {} }: ToolLink): { values: Record<string, string | boolean | number> } | { problem: string } {
  if (input && tool.inputKey === 'token') return { problem: 'it brings a token, which does not belong in a link' };
  const form = tool.render && FORM_OPTIONS[tool.render];
  if (input && !tool.inputKey && !form) return { problem: `${tool.title} takes no input` };
  const values: Record<string, string | boolean | number> = {};
  for (const [name, text] of Object.entries(options)) {
    if (form) {
      if (!form.includes(name)) return { problem: `${tool.title} has no option ${name}` };
      values[name] = text;
      continue;
    }
    const option = tool.options?.find((o) => o.key === name);
    if (!option) return { problem: `${tool.title} has no option ${name}` };
    const value = optionOf(option, text);
    if (value === null) return { problem: `${option.label} cannot be ${text}` };
    values[name] = value;
  }
  const problem = form && formProblem(tool, { input, options });
  return problem ? { problem } : { values };
}

function optionOf(option: ToolOption, text: string): string | boolean | number | null {
  switch (option.type) {
    case 'boolean':
      return text === 'true' ? true : text === 'false' ? false : null;
    case 'number':
      return /^\d{1,6}$/.test(text) && (!option.range || (Number(text) >= option.range[0] && Number(text) <= option.range[1])) ? Number(text) : null;
    case 'select':
      return option.choices?.some((c) => c.value === text) ? text : null;
    default:
      return text;
  }
}

/** What of a form's options its link has: a box or a list left empty is not as the tool opens, so it is named. */
export function changedForm({ server, types, ports }: Record<string, unknown>): Record<string, string> {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : undefined);
  const asked = text(types)?.split(',');
  // In the order the tool lists them, as its tab has them.
  const listed = asked && DNS_RECORD_TYPES.filter((t) => asked.includes(t)).join(',');
  const kept = { server: text(server) || undefined, types: listed === DEFAULT_DNS_TYPES.join(',') ? undefined : listed, ports: text(ports)?.split(/[\s,;]+/).join(', ') === SCAN_PORTS_TEXT ? undefined : text(ports) };
  return Object.fromEntries(Object.entries(kept).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
}

/** The options that are not as the tool opens, for its link. */
export function changedOptions(tool: ToolDescriptor, values: Record<string, string | boolean | number>): Record<string, string> {
  return Object.fromEntries((tool.options ?? []).filter((o) => values[o.key] !== undefined && values[o.key] !== o.default && String(values[o.key]) !== '').map((o) => [o.key, String(values[o.key])]));
}

/** The JWT tab's verdict once a key is given: valid and when it expires, or what is wrong. */
function jwtSummary(result: Record<string, unknown>): ToolSummary | null {
  if (typeof result['valid'] !== 'boolean') return null;
  const how = `${result['algorithm']}, ${result['keyFormat']}${result['kid'] ? ` "${result['kid']}"` : ''}`;
  if (!result['valid']) return { ok: false, text: `Invalid (${how}): ${(result['problems'] as string[]).join('; ')}` };
  const expiresAt = typeof result['expiresAt'] === 'string' ? Date.parse(result['expiresAt']) : null;
  const left = expiresAt !== null ? expiresAt - Date.now() : null;
  const expiry = left === null ? '' : left > 0 ? `, expires ${relativeTime(left)}` : `, expired ${relativeTime(left)} but within the clock skew`;
  return { ok: true, text: `Valid: signature verified (${how})${expiry}` };
}

export const TOOLS: ToolDescriptor[] = [
  {
    id: 'json-format',
    title: 'JSON format',
    description: 'Pretty-print or minify JSON.',
    commandId: 'tools.json.format',
    inputKey: 'text',
    inputLanguage: 'json',
    outputLanguage: 'json',
    placeholder: '{"paste":"json here"}',
    options: [
      { key: 'indent', label: 'Indent', type: 'select', default: '2', choices: [{ value: '2', label: '2 spaces' }, { value: '4', label: '4 spaces' }, { value: '0', label: 'Minified' }] },
      { key: 'sortKeys', label: 'Sort keys', type: 'boolean', default: false },
    ],
    live: true,
  },
  {
    id: 'jwt',
    title: 'JWT',
    description: 'Decode a token, check its expiry, verify its signature.',
    commandId: 'tools.jwt.decode',
    inputKey: 'token',
    outputLanguage: 'json',
    placeholder: 'eyJhbGciOi...',
    secondInput: {
      key: 'key',
      label: 'Validate with',
      placeholder: 'A shared secret (HS256/384/512), or a public key or certificate (RS, PS, ES, EdDSA): PEM, base64-wrapped PEM, base64, JWK or JWK set',
      commandId: 'tools.jwt.verify',
    },
    options: [
      { key: 'base64Secret', label: 'Secret is base64', type: 'boolean', default: false },
      { key: 'clockSkewSeconds', label: 'Clock skew (s)', type: 'number', default: 0, range: [0, 86_400] },
      { key: 'issuer', label: 'Issuer', type: 'text', default: '', placeholder: 'any' },
      { key: 'audience', label: 'Audience', type: 'text', default: '', placeholder: 'any' },
    ],
    summary: jwtSummary,
    live: true,
  },
  {
    id: 'base64-encode',
    title: 'Base64 encode',
    description: 'Text to base64.',
    commandId: 'tools.base64.encode',
    inputKey: 'text',
    options: [{ key: 'urlSafe', label: 'URL safe', type: 'boolean', default: false }],
    live: true,
  },
  { id: 'base64-decode', title: 'Base64 decode', description: 'Base64 to text.', commandId: 'tools.base64.decode', inputKey: 'text', live: true },
  {
    id: 'url-encode',
    title: 'URL encode',
    description: 'Percent-encode text.',
    commandId: 'tools.url.encode',
    inputKey: 'text',
    options: [{ key: 'component', label: 'Encode reserved chars', type: 'boolean', default: true }],
    live: true,
  },
  { id: 'url-decode', title: 'URL decode', description: 'Decode percent-encoded text.', commandId: 'tools.url.decode', inputKey: 'text', live: true },
  {
    id: 'hash',
    title: 'Hash',
    description: 'MD5, SHA-1, SHA-256, SHA-512.',
    commandId: 'tools.hash.digest',
    inputKey: 'text',
    options: [
      {
        key: 'algorithm',
        label: 'Algorithm',
        type: 'select',
        default: 'sha256',
        choices: [{ value: 'md5', label: 'MD5' }, { value: 'sha1', label: 'SHA-1' }, { value: 'sha256', label: 'SHA-256' }, { value: 'sha512', label: 'SHA-512' }],
      },
    ],
    live: true,
  },
  {
    id: 'uuid',
    title: 'UUID',
    description: 'Generate v4 UUIDs.',
    commandId: 'tools.uuid.generate',
    options: [
      { key: 'count', label: 'Count', type: 'number', default: 1, range: [1, 100] },
      { key: 'uppercase', label: 'Uppercase', type: 'boolean', default: false },
    ],
  },
  { id: 'random', title: 'Random string', description: 'Passwords, keys and test data, optionally from a seed.', commandId: 'tools.random.string', render: 'random' },
  { id: 'timestamp', title: 'Timestamp', description: 'Convert between unix and ISO.', commandId: 'tools.timestamp.convert', inputKey: 'value', outputLanguage: 'json', placeholder: 'now, 1700000000, or 2026-01-01T00:00:00Z', live: true },
  {
    id: 'qr',
    title: 'QR code',
    description: 'Encode text or a URL as a QR code.',
    commandId: 'tools.qr.encode',
    inputKey: 'text',
    placeholder: 'https://example.com',
    options: [
      {
        key: 'errorCorrection',
        label: 'Error correction',
        type: 'select',
        default: 'M',
        choices: [{ value: 'L', label: 'L (7%)' }, { value: 'M', label: 'M (15%)' }, { value: 'Q', label: 'Q (25%)' }, { value: 'H', label: 'H (30%)' }],
      },
      { key: 'margin', label: 'Margin', type: 'number', default: 4, range: [0, 8] },
      { key: 'moduleSize', label: 'Module px', type: 'number', default: 8, range: [1, 32] },
    ],
    render: 'qr',
    live: true,
  },
  { id: 'dns', title: 'DNS lookup', description: 'Every record type, the CNAME chain, any resolver.', commandId: 'tools.dns.lookup', render: 'dns' },
  { id: 'netscan', title: 'Network scanner', description: 'The machines on a private network and their open ports.', commandId: 'tools.netscan.run', render: 'netscan' },
];

/** The option values as the command takes them. */
export function coerce(values: Record<string, string | boolean | number>, options: ToolOption[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const opt of options) {
    const v = values[opt.key];
    if (opt.key === 'indent') out[opt.key] = Number(v);
    else if (opt.type === 'text') {
      if (String(v).trim()) out[opt.key] = String(v).trim();
    } else out[opt.key] = v;
  }
  return out;
}
