import { QuiverError } from '../errors';
import { quotePosix, quotePowerShell } from '../shell';
import { dotenvEntries, isValidDotenvKey, parseDotenv } from './env';

/**
 * Secret sets of the Env files module: named key/value sets that exist only encrypted on this machine. This file is
 * the pure half: what a set looks like to its readers, the text a set is imported from, and the text it is exported as.
 * No message built here ever quotes a value: they end up in toasts, in the terminal and in what agents read.
 */

/** A row of a set. `secretValue` is the mask, never the value, except in what `env.secrets.reveal` returns. */
export interface EnvSecretEntry {
  key: string;
  secretValue: string;
  /** The stored value is an empty string. */
  empty: boolean;
  /** False for a value this machine cannot decrypt (it came with the project, an archive or another machine): it has to be entered again. */
  readable: boolean;
}

export interface EnvSecretSetSummary {
  id: string;
  name: string;
  keys: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EnvSecretSet {
  id: string;
  name: string;
  /** Encrypted like the values; the mask for agents. Null when there is none or it cannot be read here. */
  note: string | null;
  entries: EnvSecretEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface EnvSecretPair {
  key: string;
  value: string;
}

export const ENV_SECRET_FORMATS = ['dotenv', 'json', 'yaml', 'shell', 'powershell'] as const;
export type EnvSecretFormat = (typeof ENV_SECRET_FORMATS)[number];

export const ENV_SECRET_FORMAT_LABELS: Record<EnvSecretFormat, string> = {
  dotenv: '.env',
  json: 'JSON',
  yaml: 'YAML',
  shell: 'Shell (export)',
  powershell: 'PowerShell ($env:)',
};

export const ENV_SECRET_FORMAT_EXTENSIONS: Record<EnvSecretFormat, string> = { dotenv: 'env', json: 'json', yaml: 'yaml', shell: 'sh', powershell: 'ps1' };

// ---------- export ----------

const DOTENV_BARE = /^[\w./:@%+,=-]+$/;

/**
 * A value the readers of `.env` files agree on (the dotenv packages, `docker compose`, a shell's `source`): bare when
 * it is plain, else in single quotes, where nothing is expanded or unescaped and lines may break. Only a value holding
 * a `'` or a carriage return needs double quotes, with `\`, `"`, `$` and backticks escaped.
 */
function dotenvValue(value: string): string {
  if (value === '' || DOTENV_BARE.test(value)) return value;
  if (!/['\r]/.test(value)) return `'${value}'`;
  return `"${value.replace(/[\\"$`]/g, '\\$&').replace(/\r/g, '\\r')}"`;
}

/** Double-quoted YAML: JSON's escapes, plus the characters YAML does not allow (or folds) as they are. Always quoted, so `no`, `1e3` and `null` stay strings. */
function yamlString(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** A key YAML reads as a string when bare; `NO`, `1`, `.5` and `-` are something else to some parsers. */
function yamlKey(key: string): string {
  return /^[A-Za-z_][\w.-]*$/.test(key) && !/^(y|n|yes|no|on|off|true|false|null)$/i.test(key) ? key : yamlString(key);
}

const SHELL_NAME = /^[A-Za-z_]\w*$/;

/** The set as text in one of the formats, ending with a line break. Throws for a key the format cannot hold. */
export function formatEnvSecrets(format: EnvSecretFormat, pairs: readonly EnvSecretPair[]): string {
  if (!pairs.length) return format === 'json' || format === 'yaml' ? '{}\n' : '';
  const lines = (line: (p: EnvSecretPair) => string) => pairs.map((p) => `${line(p)}\n`).join('');
  switch (format) {
    case 'dotenv':
      return lines((p) => `${p.key}=${dotenvValue(p.value)}`);
    case 'json':
      // Written out rather than through an object, which would reorder number-like keys and lose `__proto__`.
      return `{\n${pairs.map((p) => `  ${JSON.stringify(p.key)}: ${JSON.stringify(p.value)}`).join(',\n')}\n}\n`;
    case 'yaml':
      return lines((p) => `${yamlKey(p.key)}: ${yamlString(p.value)}`);
    case 'shell': {
      const bad = pairs.filter((p) => !SHELL_NAME.test(p.key)).map((p) => p.key);
      if (bad.length) throw new QuiverError('INVALID_INPUT', `A shell cannot export ${bad.join(', ')}: names use letters, digits and _ only. Rename ${bad.length > 1 ? 'them' : 'it'} or pick another format.`);
      return lines((p) => `export ${p.key}=${quotePosix(p.value)}`);
    }
    case 'powershell':
      return lines((p) => `${SHELL_NAME.test(p.key) ? `$env:${p.key}` : `\${env:${p.key}}`} = ${quotePowerShell(p.value)}`);
  }
}

/**
 * The same as the content of a file. Windows PowerShell 5.1 reads a script without a byte order mark in the system's
 * code page, so one holding anything but ASCII gets the mark.
 */
export function envSecretsFileText(format: EnvSecretFormat, pairs: readonly EnvSecretPair[]): string {
  const text = formatEnvSecrets(format, pairs);
  return format === 'powershell' && /[^\x00-\x7f]/.test(text) ? `\ufeff${text}` : text;
}

/** The file name suggested for an export: the set's name without what a file system refuses. */
export function envSecretsFileName(name: string, format: EnvSecretFormat): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return `${base || 'secrets'}.${ENV_SECRET_FORMAT_EXTENSIONS[format]}`;
}

// ---------- import ----------

export interface EnvSecretsImport {
  format: 'dotenv' | 'json';
  /** One per key, the last one winning, in the order of the text. */
  pairs: EnvSecretPair[];
  /** Lines of a dotenv text that are neither a pair, a comment nor blank, by number. */
  invalidLines: number[];
}

/** Why a value cannot be stored, or null: no environment variable can hold a NUL. */
export function envSecretValueProblem(value: string): string | null {
  return value.includes('\0') ? 'holds a NUL character, which no environment variable can' : null;
}

/** Why a key cannot be stored, or null. The key is quoted, so call it only with something meant as one. */
export function envSecretKeyProblem(key: string): string | null {
  return isValidDotenvKey(key) ? null : `Invalid key "${key}": letters, digits, _ . - only`;
}

function checked(result: EnvSecretsImport): EnvSecretsImport {
  if (!result.pairs.length) throw new QuiverError('INVALID_INPUT', 'No keys found: expected KEY=value lines or a flat JSON object');
  for (const p of result.pairs) {
    const problem = envSecretKeyProblem(p.key) ?? (envSecretValueProblem(p.value) ? `${p.key} ${envSecretValueProblem(p.value)}` : null);
    if (problem) throw new QuiverError('INVALID_INPUT', problem);
  }
  return result;
}

export function parseDotenvSecrets(text: string): EnvSecretsImport {
  const doc = parseDotenv(text.replace(/^\ufeff/, ''));
  return checked({
    format: 'dotenv',
    pairs: dotenvEntries(doc)
      .filter((e) => !e.shadowed)
      .map((e) => ({ key: e.key, value: e.value })),
    invalidLines: doc.lines.filter((l) => l.kind === 'invalid').map((l) => l.line),
  });
}

/** Numbers as they are written, so a 64-bit id or `1.50` is not changed on the way in. */
function numbersAsWritten(_key: string, value: unknown, context?: { source?: string }): unknown {
  return typeof value === 'number' ? (context?.source ?? String(value)) : value;
}

function parseJsonSecrets(text: string): EnvSecretsImport {
  let value: unknown;
  try {
    value = JSON.parse(text, numbersAsWritten);
  } catch (err) {
    // The engine's message quotes the text around the mistake, which may be a secret: only the line is kept, when it gives one.
    const at = /position (\d+)/.exec((err as Error).message)?.[1];
    const line = at === undefined ? null : text.slice(0, Number(at)).split('\n').length;
    throw new QuiverError('INVALID_INPUT', `The text starts like JSON but is not valid JSON${line ? ` (line ${line})` : ''}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new QuiverError('INVALID_INPUT', 'Expected a flat JSON object of names and values');
  const entries = Object.entries(value);
  const nested = entries.filter(([, v]) => v !== null && typeof v === 'object').map(([k]) => k);
  if (nested.length) throw new QuiverError('INVALID_INPUT', `Expected a flat JSON object: ${nested.join(', ')} ${nested.length > 1 ? 'hold objects or lists' : 'holds an object or a list'}`);
  return checked({ format: 'json', pairs: entries.map(([key, v]) => ({ key, value: v === null ? '' : String(v) })), invalidLines: [] });
}

/** Pasted text, dotenv or a flat JSON object, as pairs. */
export function parseEnvSecrets(text: string): EnvSecretsImport {
  const trimmed = text.replace(/^\ufeff/, '').trim();
  return /^[{[]/.test(trimmed) ? parseJsonSecrets(trimmed) : parseDotenvSecrets(text);
}
