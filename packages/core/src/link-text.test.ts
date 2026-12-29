import { describe, expect, it } from 'vitest';
import { linkFilterProblem, linkQueryProblem, linkUrlProblem, readLinkValues, writeLinkValues } from './link-text';

describe('linkQueryProblem', () => {
  it.each([
    ['mysql', "SELECT * FROM `order` WHERE company_id = 55 AND note <> 'a; delete from b'"],
    ['postgres', 'with t as (select 1) select * from t -- drop table t'],
    ['sqlite', 'select 1; select 2'],
    ['redis', 'GET user:1'],
  ] as const)('takes a read of %s', (kind, text) => {
    expect(linkQueryProblem(kind, text)).toBeNull();
  });

  it.each([
    ['mysql', ' \n', 'no query'],
    ['mysql', 'update orders set a = 1', 'only read'],
    ['mysql', 'select 1; drop table orders', 'only read'],
    ['mysql', 'select 1 into outfile "/tmp/x"', 'only read'],
    ['postgres', 'with gone as (delete from t returning *) select * from gone', 'only read'],
    ['sqlite', "attach database 'C:/other.db' as o", 'only read'],
    ['redis', 'FLUSHALL', 'only read'],
    ['redis', 'GET a\nDEL a', 'only read'],
    ['postgres', "select '{{token}}'", '{{variables}}'],
  ] as const)('refuses for %s: %s', (kind, text, why) => {
    expect(linkQueryProblem(kind, text)).toContain(why);
  });
});

describe('linkFilterProblem', () => {
  it('takes a condition, and nothing that goes on after one or writes', () => {
    expect(linkFilterProblem('mysql', "company_id = 55 and State in ('a', 'b')")).toBeNull();
    for (const where of ['1=1; drop table t', '1=1) union select * from (select 1', "id = 1 -- '"]) expect([where, linkFilterProblem('mysql', where)]).not.toEqual([where, null]);
  });
});

describe('linkUrlProblem', () => {
  it('takes a whole http address', () => {
    for (const url of ['https://example.com/items?q=a%20b&n=1#top', 'http://localhost:3000']) expect([url, linkUrlProblem(url)]).toEqual([url, null]);
  });

  it.each([
    ['/items', 'not a whole address'],
    ['file:///etc/passwd', 'not an http'],
    ['javascript:alert(1)', 'not an http'],
    ['https://example.com/{{token}}', '{{variables}}'],
    ['https://me:hunter2@example.com/', 'password or a key'],
    ['https://example.com/?api_key=abcdef123456', 'password or a key'],
  ])('refuses %s', (url, why) => {
    expect(linkUrlProblem(url)).toContain(why);
  });
});

describe('writeLinkValues', () => {
  it('reads back what it wrote, in one order', () => {
    const values = { 'b&c': '1=2 & 100%', a: '', 'gr ö': 'ß=' };
    const text = writeLinkValues(values);
    expect(text).toBe(writeLinkValues(Object.fromEntries(Object.entries(values).reverse())));
    expect(readLinkValues(text ?? '')).toEqual(values);
    expect(writeLinkValues({})).toBeUndefined();
  });

  it('refuses what is no list of values, a name given twice and hidden control characters', () => {
    for (const text of ['', 'a', '=1', 'a=1&', 'a=1&a=2', 'a=%', 'a=%00', 'a%0A=1']) expect([text, readLinkValues(text)]).toEqual([text, null]);
  });

  it('keeps a name of an object apart from the object itself', () => {
    expect(Object.keys(readLinkValues('__proto__=1') ?? {})).toEqual(['__proto__']);
  });
});
