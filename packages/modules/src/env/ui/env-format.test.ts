import { describe, expect, it } from 'vitest';
import { ENV_MASK, dotenvEntries, parseDotenv, type EnvFileContent } from '@quiver/core';
import { maskedText } from './env-format';

describe('maskedText', () => {
  it('masks the lines the parser counted, whatever breaks them', () => {
    for (const eol of ['\n', '\r\n', '\r'] as const) {
      const text = ['# c', 'API_TOKEN=fake-token', 'NAME=app', 'DB_PASSWORD="fake-a', 'fake-b"', 'LAST=1', ''].join(eol);
      const doc = parseDotenv(text);
      const shown = maskedText({ text, entries: dotenvEntries(doc), eol: doc.eol } as EnvFileContent);
      expect(shown).toBe(['# c', `API_TOKEN=${ENV_MASK}`, 'NAME=app', `DB_PASSWORD="${ENV_MASK}"`, 'LAST=1', ''].join(eol));
    }
  });
});
