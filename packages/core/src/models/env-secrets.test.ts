import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { QuiverError } from '../errors';
import { tokenizePosix } from '../shell';
import { ENV_SECRET_FORMATS, decryptBound, encryptBound, envSecretsFileName, envSecretsFileText, formatEnvSecrets, guardSecrets, parseDotenvSecrets, parseEnvSecrets, type EnvSecretPair } from './env-secrets';

/** Every awkward thing a value can hold. All made up. */
const PAIRS: EnvSecretPair[] = [
  { key: 'PLAIN', value: 'fake-value_1.2:3/4@5=6' },
  { key: 'EMPTY', value: '' },
  { key: 'SPACES', value: '  two  spaces ' },
  { key: 'HASH', value: 'a#b # not a comment' },
  { key: 'DOLLAR', value: '$HOME ${PLAIN} $(whoami) $$' },
  { key: 'BACKTICK', value: 'a`whoami`b' },
  { key: 'SINGLE', value: "it's" },
  { key: 'DOUBLE', value: 'say "hi"' },
  { key: 'BOTH', value: `'"$X\`\\n` },
  { key: 'BACKSLASH', value: 'C:\\new\\table\\' },
  { key: 'PEM', value: '-----BEGIN FAKE KEY-----\nabc+/=\n\n-----END FAKE KEY-----\n' },
  { key: 'PEM_QUOTED', value: "line 'one'\nline \"two\" $X" },
  { key: 'CRLF', value: 'one\r\ntwo' },
  { key: 'TABS', value: 'a\tb' },
  { key: 'UNICODE', value: 'pässwörd ключ 鍵 🔑' },
  { key: 'CURLY', value: 'a‘b’c‚d‛e“f”' },
  { key: 'SEPARATORS', value: 'a\u2028b\u2029c\u0085d\u007fe\ufefff' },
  { key: 'YAML_NO', value: 'no' },
  { key: 'YAML_NUMBER', value: '0123' },
  { key: 'YAML_ISH', value: '- a: {b: [c]} &d *e !f' },
];
const ODD_KEYS: EnvSecretPair[] = [
  { key: 'NO', value: 'a' },
  { key: '1ST', value: 'b' },
  { key: '10', value: 'c' },
  { key: 'app.name-x', value: 'd' },
  { key: '__proto__', value: 'e' },
  { key: '-', value: 'f' },
];
const map = (pairs: readonly EnvSecretPair[]) => pairs.map((p) => [p.key, p.value]);
const errorOf = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(QuiverError);
    return (err as Error).message;
  }
  throw new Error('did not throw');
};

describe('formatEnvSecrets', () => {
  it('.env reads back as it was, whatever the value holds', () => {
    const all = [...PAIRS, ...ODD_KEYS];
    const back = parseDotenvSecrets(formatEnvSecrets('dotenv', all));
    expect(map(back.pairs)).toEqual(map(all));
    expect(back.invalidLines).toEqual([]);
  });

  it('.env leaves plain values bare and puts the rest in single quotes, where no reader expands anything', () => {
    const text = formatEnvSecrets('dotenv', PAIRS);
    expect(text).toContain('PLAIN=fake-value_1.2:3/4@5=6\n');
    expect(text).toContain('EMPTY=\n');
    expect(text).toContain("DOLLAR='$HOME ${PLAIN} $(whoami) $$'\n");
    expect(text).toContain('BOTH="\'\\"\\$X\\`\\\\n"\n');
  });

  it(".env values in single quotes read the same in Node's own parser", () => {
    const simple = PAIRS.filter((p) => !/['\r]|\\$/.test(p.value));
    expect(parseEnv(formatEnvSecrets('dotenv', simple))).toEqual(Object.fromEntries(map(simple)));
  });

  it('.env closes a value ending in a backslash where every reader sees it, so the next key is not swallowed', () => {
    const pairs = [{ key: 'DIR', value: 'C:\\some dir\\' }, { key: 'NEXT', value: "a 'b'" }, { key: 'PAD', value: '==' }];
    const text = formatEnvSecrets('dotenv', pairs);
    expect(text).toContain('DIR="C:\\\\some dir\\\\"\n');
    // Python's and Ruby's readers take \' for an escaped quote.
    expect(text).not.toMatch(/\\'/);
    expect(map(parseDotenvSecrets(text).pairs)).toEqual(map(pairs));
    expect(parseEnv(text).NEXT).toBe("a 'b'");
  });

  it('refuses an invalid or repeated key in every format, on one line and without a value', () => {
    for (const format of ENV_SECRET_FORMATS) {
      for (const key of ['A=1;whoami;B', "A} = 1; whoami; ${env:B", 'A\nB', '', 'A B']) {
        const message = errorOf(() => formatEnvSecrets(format, [{ key: 'OK', value: '1' }, { key, value: 'fake-secret' }]));
        expect(message).toMatch(/^Cannot export ".*": keys use letters/);
        expect(message).not.toContain('fake-secret');
      }
      expect(errorOf(() => formatEnvSecrets(format, [{ key: 'A', value: 'fake-secret' }, { key: 'A', value: '2' }]))).toBe('Cannot export A: given more than once');
    }
  });

  it('JSON reads back, in order', () => {
    const all = [...PAIRS, ...ODD_KEYS];
    const text = formatEnvSecrets('json', all);
    expect(map(parseEnvSecrets(text).pairs).sort()).toEqual(map(all).sort());
    expect([...text.matchAll(/^ {2}"([^"]+)":/gm)].map((m) => m[1])).toEqual(all.map((p) => p.key));
  });

  it('YAML reads back as strings, in YAML 1.2 and 1.1', () => {
    const all = [...PAIRS, ...ODD_KEYS];
    const text = formatEnvSecrets('yaml', all);
    for (const version of ['1.2', '1.1'] as const) {
      const back = parseYaml(text, { version, mapAsMap: true }) as Map<unknown, unknown>;
      expect([...back]).toEqual(map(all));
    }
    // Nothing a YAML reader may refuse or fold is left as it is.
    expect(text).not.toMatch(/[\u007f-\u009f\u2028\u2029\ufeff]/);
  });

  it('shell exports are one literal word each', () => {
    const words = tokenizePosix(formatEnvSecrets('shell', PAIRS)).map((t) => t.value);
    expect(words).toEqual(PAIRS.flatMap((p) => ['export', `${p.key}=${p.value}`]));
  });

  it('a shell name with other characters is refused by name; PowerShell takes it in braces', () => {
    const message = errorOf(() => formatEnvSecrets('shell', [{ key: 'app.name', value: 'hidden-value' }, { key: 'OK', value: '1' }]));
    expect(message).toContain('app.name');
    expect(message).not.toContain('hidden-value');
    expect(formatEnvSecrets('powershell', [{ key: 'app.name-x', value: "it's" }])).toBe("${env:app.name-x} = 'it''s'\n");
    expect(formatEnvSecrets('powershell', [{ key: 'A', value: '$env:B `n' }])).toBe("$env:A = '$env:B `n'\n");
  });

  it('PowerShell doubles its curly single quotes too', () => {
    expect(formatEnvSecrets('powershell', [{ key: 'A', value: 'a‘b’c‚d‛' }])).toBe("$env:A = 'a‘‘b’’c‚‚d‛‛'\n");
  });

  it('an empty set is an empty document', () => {
    expect(ENV_SECRET_FORMATS.map((f) => formatEnvSecrets(f, []))).toEqual(['', '{}\n', '{}\n', '', '']);
  });

  it('only a PowerShell file with more than ASCII gets a byte order mark', () => {
    const mark = '\ufeff';
    expect(envSecretsFileText('powershell', [{ key: 'A', value: 'é' }]).startsWith(mark)).toBe(true);
    expect(envSecretsFileText('powershell', [{ key: 'A', value: 'e' }]).startsWith(mark)).toBe(false);
    expect(envSecretsFileText('dotenv', [{ key: 'A', value: 'é' }]).startsWith(mark)).toBe(false);
  });
});

/** The real shells, where this machine has them: they are what the text is for. */
describe('exports run by a real shell', () => {
  const runs = (program: string, args: string[]) => {
    try {
      execFileSync(program, args, { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  // Each value as hex of its UTF-8 bytes, so the shell's own output encoding has no say.
  const node = process.execPath;
  const dump = `const o={};for(const k of ${JSON.stringify(PAIRS.map((p) => p.key))})o[k]=process.env[k]??"";process.stdout.write(Buffer.from(JSON.stringify(o)).toString("hex"))`;
  const read = (out: string) => JSON.parse(Buffer.from(out.trim(), 'hex').toString('utf8')) as Record<string, string>;
  const inFile = (name: string, text: string, use: (dir: string, file: string) => string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'quiver-env-secrets-'));
    try {
      writeFileSync(path.join(dir, 'dump.js'), dump);
      writeFileSync(path.join(dir, name), text);
      return read(use(dir, path.join(dir, name)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const expected = Object.fromEntries(map(PAIRS));

  it.skipIf(!runs('sh', ['-c', 'exit 0']))('sh', () => {
    const got = inFile('fake.sh', envSecretsFileText('shell', PAIRS), (dir) => execFileSync('sh', ['-c', '. ./fake.sh; "$0" dump.js', node.replace(/\\/g, '/')], { cwd: dir, encoding: 'utf8' }));
    // The sh of Git for Windows drops a carriage return before a line break in any script it reads.
    expect(got).toEqual(process.platform === 'win32' ? { ...expected, CRLF: 'one\ntwo' } : expected);
  });

  for (const program of ['pwsh', 'powershell']) {
    it.skipIf(!runs(program, ['-NoProfile', '-Command', 'exit 0']))(program, { timeout: 60_000 }, () => {
      const got = inFile('fake.ps1', envSecretsFileText('powershell', PAIRS), (dir) =>
        execFileSync(program, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. ./fake.ps1; & '${node.replace(/'/g, "''")}' dump.js`], { cwd: dir, encoding: 'utf8' }),
      );
      expect(got).toEqual(expected);
    });
  }
});

describe('parseEnvSecrets', () => {
  it('takes dotenv text: the last duplicate wins, broken lines are reported by number', () => {
    const got = parseEnvSecrets('\ufeff# c\nexport A="x\\ny"\nB=1 # note\nnot a pair\nA=2\r\n');
    expect(got).toEqual({ format: 'dotenv', pairs: [{ key: 'B', value: '1' }, { key: 'A', value: '2' }], invalidLines: [4] });
  });

  it('takes a flat JSON object, numbers as written', () => {
    const got = parseEnvSecrets(' {"A": "x\\ny", "ID": 12345678901234567890, "RATE": 1.50, "ON": true, "NONE": null}\n');
    expect(got.format).toBe('json');
    expect(map(got.pairs)).toEqual([['A', 'x\ny'], ['ID', '12345678901234567890'], ['RATE', '1.50'], ['ON', 'true'], ['NONE', '']]);
  });

  it('refuses nested, broken and empty input without quoting a value', () => {
    const nested = errorOf(() => parseEnvSecrets('{"A": "fake-secret", "DB": {"PASS": "fake-secret"}, "L": ["fake-secret"]}'));
    expect(nested).toContain('DB, L hold objects or lists');
    const broken = [
      errorOf(() => parseEnvSecrets('{"A": "x",\n"B": fake-secret}')),
      errorOf(() => parseEnvSecrets('{"A": "fake-secret"')),
      errorOf(() => parseEnvSecrets('["fake-secret"]')),
      errorOf(() => parseEnvSecrets('fake-secret')),
      errorOf(() => parseEnvSecrets('')),
      errorOf(() => parseEnvSecrets('{"A": "fake-secret\\u0000"}')),
    ];
    expect(errorOf(() => parseEnvSecrets('{"A": "fake-secret"\n"B": 1}'))).toBe('The text starts like JSON but is not valid JSON (line 2)');
    for (const message of [nested, ...broken]) expect(message).not.toContain('fake-secret');
  });

  it('refuses a key or certificate pasted over several lines without quotes', () => {
    const pem = '-----BEGIN FAKE KEY-----\nfakeAAAA\nfakeBBB=\n-----END FAKE KEY-----';
    for (const [text, line] of [[`A=1\nKEY=${pem}\n`, 2], [pem, 1], [`KEY=\n${pem}`, 2], [`KEY="${pem}`, 1]] as const) {
      const message = errorOf(() => parseEnvSecrets(text));
      expect(message).toMatch(new RegExp(`^Line ${line} starts a key or certificate`));
      expect(message).not.toContain('fake');
    }
    expect(parseEnvSecrets(`KEY="${pem}"\nB=2`).pairs[0].value).toBe(pem);
    // On one line with written-out breaks it is a whole value.
    expect(parseEnvSecrets('KEY=-----BEGIN FAKE KEY-----\\nfake\\n-----END FAKE KEY-----').pairs).toHaveLength(1);
  });

  it('refuses a piece of base64 that would become a key name, without saying what it is', () => {
    for (const piece of ['ZmFrZQ==', 'ZmFrZS1zZWNyZXQtZmFrZS1zZWNyZXQ=', 'JBSWY3DPEHPK3PXPJBSWY3DP===']) {
      const message = errorOf(() => parseEnvSecrets(`A=1\n${piece}\n`));
      expect(message).toContain('Line 2 looks like a piece of a key or token');
      expect(message).not.toContain(piece.slice(0, 6));
    }
    const names = ['EMPTY=', 'NEXT_PUBLIC_GOOGLE_ANALYTICS_MEASUREMENT_ID=', 'nextPublicGoogleAnalyticsId=', 'SEPARATOR==', 'EQUALS="="', 'ZmFrZS1zZWNyZXQtZmFrZS1zZWNyZXQ=""'];
    expect(parseEnvSecrets(names.join('\n')).pairs).toHaveLength(names.length);
  });

  it('refuses a key no format could hold', () => {
    expect(errorOf(() => parseEnvSecrets('{"MY KEY": "fake-secret"}'))).toBe('Invalid key "MY KEY": letters, digits, _ . - only');
  });
});

describe('bound secrets', () => {
  const plain = { available: true, encrypt: (text: string) => `enc:${Buffer.from(text).toString('base64')}`, decrypt: (cipher: string) => Buffer.from(cipher.slice(4), 'base64').toString() };

  it('are read back in their own place only, behind the guard and without it', () => {
    for (const secrets of [plain, guardSecrets(plain)]) {
      const cipher = encryptBound(secrets, ['value', 'set', 'KEY'], 'fake\nvalue');
      expect(decryptBound(secrets, ['value', 'set', 'KEY'], cipher)).toBe('fake\nvalue');
      for (const place of [['value', 'set', 'OTHER'], ['value', 'other', 'KEY'], ['note', 'set', 'KEY'], ['value', 'set'], ['value', 'set', 'KEY', '']] as const) {
        expect(errorOf(() => decryptBound(secrets, place, cipher))).not.toContain('fake');
      }
      expect(() => decryptBound(secrets, ['value', 'set', 'KEY'], plain.encrypt('fake'))).toThrow(QuiverError);
    }
  });

  it('are refused by the decrypt every other store uses, which cannot be made to write one either', () => {
    const shared = guardSecrets(plain);
    expect(shared.decrypt(shared.encrypt('fake'))).toBe('fake');
    const cipher = encryptBound(shared, ['value', 'set', 'KEY'], 'fake');
    expect(errorOf(() => shared.decrypt(cipher))).toContain('belongs to a secret set');
    expect(errorOf(() => shared.encrypt(plain.decrypt(cipher)))).not.toContain('fake');
  });
});

describe('envSecretsFileName', () => {
  it('drops what a file system refuses', () => {
    expect(envSecretsFileName('Production', 'dotenv')).toBe('production.env');
    expect(envSecretsFileName('../EU: prod / "blue"', 'powershell')).toBe('eu-prod-blue.ps1');
    expect(envSecretsFileName('Продакшн 2', 'json')).toBe('продакшн-2.json');
    expect(envSecretsFileName('???', 'yaml')).toBe('secrets.yaml');
  });
});
