import { QuiverError } from '../errors';
import { quotePosix, quotePowerShell } from '../shell';
import type { SecretsApi } from '../types';
import { dotenvEntries, isValidDotenvKey, parseDotenv, type DotenvDocument } from './env';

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
  /** Encrypted like the values; the mask for agents. Null when there is none, and when there is one that cannot be read here (`noteReadable` is false then). */
  note: string | null;
  /** False for a stored note this machine cannot decrypt. It is kept until it is replaced on purpose. */
  noteReadable: boolean;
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

// ---------- encryption ----------

const BOUND_MARK = 'quiver-bound-secret:1:';

/** Where an encrypted text belongs: what it is, and the ids of its place. */
export type SecretPlace = readonly [purpose: string, ...ids: string[]];

/** What each guarded `SecretsApi` stands in front of. Only the two functions below look here. */
const unguarded = new WeakMap<SecretsApi, SecretsApi>();

const boundHeader = (place: SecretPlace): string => `${BOUND_MARK}${JSON.stringify(place)}\n`;

/**
 * The `host.secrets` every store shares, refusing what `encryptBound` made. All stores encrypt with one key, so without
 * this a cipher copied from a secret set over, say, a secret variable of an API environment would be decrypted there,
 * and that store hands its values to requests and exports.
 */
export function guardSecrets(secrets: SecretsApi): SecretsApi {
  const guarded: SecretsApi = {
    available: secrets.available,
    encrypt: (plain) => {
      if (plain.startsWith(BOUND_MARK)) throw new QuiverError('INVALID_INPUT', 'This text starts like a value of a secret set of Quiver, so it cannot be stored as another secret');
      return secrets.encrypt(plain);
    },
    decrypt: (cipher) => {
      const plain = secrets.decrypt(cipher);
      if (!plain.startsWith(BOUND_MARK)) return plain;
      throw new QuiverError('SECRET_UNAVAILABLE', 'A stored secret belongs to a secret set of the Env files module, not here, so Quiver does not use it. Enter it again in Quiver.', { reason: 'not-encrypted-here' });
    },
  };
  unguarded.set(guarded, secrets);
  return guarded;
}

/** Encrypt a text for one place only: its place is encrypted with it, and `decryptBound` reads it nowhere else. */
export function encryptBound(secrets: SecretsApi, place: SecretPlace, plain: string): string {
  return (unguarded.get(secrets) ?? secrets).encrypt(boundHeader(place) + plain);
}

/** The text `encryptBound` encrypted for this place. Throws for any other cipher, one of another place or store included. */
export function decryptBound(secrets: SecretsApi, place: SecretPlace, cipher: string): string {
  const plain = (unguarded.get(secrets) ?? secrets).decrypt(cipher);
  const header = boundHeader(place);
  if (plain.startsWith(header)) return plain.slice(header.length);
  throw new QuiverError('SECRET_UNAVAILABLE', 'This secret was stored for another place, so Quiver does not use it here', { reason: 'not-encrypted-here' });
}

// ---------- export ----------

const DOTENV_BARE = /^[\w./:@%+,=-]+$/;

/**
 * A value most readers of `.env` files agree on: bare when it is plain, else in single quotes, where nothing is
 * expanded and lines may break. Double quotes, with `\`, `"`, `$` and backticks escaped, only for a value holding a `'`
 * or a carriage return, and for one ending in a backslash: some readers (Python's and Ruby's) take `\'` for an escaped
 * quote and would read on into the next lines.
 */
function dotenvValue(value: string): string {
  // `KEY==` would be bare too, but importing takes it for the end of a base64 text.
  if (value === '' || (DOTENV_BARE.test(value) && !/^=+$/.test(value))) return value;
  if (!/['\r]|\\$/.test(value)) return `'${value}'`;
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

/** A key as a message shows it: one line and short, whatever a file made by someone else holds in its place. */
export function shownEnvSecretKey(key: string): string {
  return isValidDotenvKey(key) && key.length <= 80 ? key : JSON.stringify(key.length > 80 ? `${key.slice(0, 80)}…` : key);
}

/** The set as text in one of the formats, ending with a line break. Throws for a key that is invalid (written as it is, it could run as a command where the text is sourced), given twice, or that the format cannot hold. */
export function formatEnvSecrets(format: EnvSecretFormat, pairs: readonly EnvSecretPair[]): string {
  const invalid = pairs.filter((p) => !isValidDotenvKey(p.key));
  if (invalid.length) throw new QuiverError('INVALID_INPUT', `Cannot export ${invalid.map((p) => shownEnvSecretKey(p.key)).join(', ')}: keys use letters, digits, _ . - only`);
  const twice = pairs.filter((p, i) => pairs.findIndex((q) => q.key === p.key) !== i);
  if (twice.length) throw new QuiverError('INVALID_INPUT', `Cannot export ${twice.map((p) => shownEnvSecretKey(p.key)).join(', ')}: given more than once`);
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

/**
 * Refuse a dotenv text that holds a secret pasted without quotes over several lines. Read line by line, only its first
 * line would be the value, and a base64 line ending in `=` would be a key, stored readable and listed to agents. The
 * message gives the line, never what is on it.
 */
function refusePiecesOfSecrets(doc: DotenvDocument): void {
  for (const l of doc.lines) {
    if (l.kind === 'blank' || l.kind === 'comment' || l.quote) continue;
    const text = l.kind === 'pair' ? l.value! : l.raw[0].trim();
    if (/^["'`]?-----BEGIN/.test(text) && !text.includes('-----END')) {
      throw new QuiverError('INVALID_INPUT', `Line ${l.line} starts a key or certificate (-----BEGIN…) without quotes around all of its lines. Nothing was imported: write it as KEY="-----BEGIN…" with the closing quote after the last line, or add it by itself in the set.`);
    }
    if (l.kind === 'pair' && looksLikePieceOfSecret(l)) {
      throw new QuiverError('INVALID_INPUT', `Line ${l.line} looks like a piece of a key or token, not KEY=value, and its start would be stored readable as a key name. Nothing was imported: put quotes around a value of several lines, or write ="" (or ="=") if this really is a key with that value.`);
    }
  }
}

/** `YWJjZA==`: a base64 text ending in its padding, which reads as a key with the value `=`, or as one with none. */
function looksLikePieceOfSecret({ key = '', value = '', raw }: DotenvDocument['lines'][number]): boolean {
  if (!/^=*$/.test(value) || !/^[\w-]+$/.test(key) || !raw[0].trim().startsWith(`${key}=`)) return false;
  const padded = (key.length + 1 + value.length) % 4 === 0;
  if (value) return padded || key.length >= 16;
  return padded && key.length >= 20 && /[a-z]/.test(key) && /[A-Z]/.test(key) && /\d/.test(key);
}

export function parseDotenvSecrets(text: string): EnvSecretsImport {
  const doc = parseDotenv(text.replace(/^\ufeff/, ''));
  refusePiecesOfSecrets(doc);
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
