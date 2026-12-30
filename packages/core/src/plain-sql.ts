import type { SqlToken } from './sql';

/**
 * SQL for a server whose engine is not known (Metabase's). Engines do not agree on where a string, a name or a comment
 * ends, and a text that ends one somewhere else runs what another only shows. So this does not read SQL the way any
 * engine does: it takes only the forms that all of them read the same, and says what is in the way of anything else.
 * When an engine is found to read one of these forms differently, leave the form out here; do not add a reading.
 */

const WORD = /[\p{L}_][\p{L}\p{M}\p{N}_]*(?:\$[\p{L}\p{M}\p{N}_]*)?/uy;
const NUMBER = /0[xX][0-9a-fA-F]+|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
/** What may stand right before a string without a space: N'…', X'…', B'…', E'…', R'…'. Oracle's Q'[…]' ends elsewhere. */
const STRING_PREFIX = /^[NXBER]$/;
/** The same for the types a value is written with, DATE'2026-01-01', which stay words of their own. */
const TYPE_PREFIX = /^(DATE|TIME|TIMESTAMP|INTERVAL)$/;
/** Of a name in backticks: nothing that opens or ends something on an engine that does not know them. */
const BACKTICK_NAME = /^(?:[^'"[\]\\;${}\n\r/-]|-(?!-)|\/(?![/*]))+$/;
/** Of square brackets: a name on SQL Server and SQLite, a list or a subscript elsewhere. Neither may end anywhere but at the `]`. */
const BRACKETS = /^(?:[\p{L}\p{M}\p{N}_\s,.():+*%&?!=<>|@-]|\/(?![/*])|'[^'\\]*'|"[^"\\]*")*$/u;
const BRACKET_NAME = /^[\p{L}\p{M}\p{N}_ .-]+$/u;
/** How a comment may start: a sign there can make it more than one, as MySQL's `/*!`, TiDB's `/*T!` and the hints of `/*+` are. */
const COMMENT_START = /^(?:[\s\p{L}\p{N}*='"([_,.;-]|$)/u;
/** A hint, which Spark reads as code: names and numbers in parentheses, no call in them, and nothing that could end elsewhere. */
const PLAIN_HINT = /^\+[\w\s,.@]*(?:\([\w\s,.@]*\)[\w\s,.@]*)*$/;
/** Words that change data, and are none in a list or a subscript: those of the column [Last Update (UTC)]. */
const CHANGES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'INTO']);

const ODD = 'has a space or a character that not every database reads as it looks. Type it again';
const differs = (what: string) => `has ${what}, which not every database reads the same way`;

/** The tokens of a text that every engine reads the same, as `tokenizeSql` gives them; else what is wrong, as the end of a sentence that starts with "it". */
export function readPlainSql(text: string): SqlToken[] | string {
  // A bare carriage return ends a comment on PostgreSQL only.
  if (/[^\S \t\r\n]|\r(?!\n)/.test(text) || /[^\P{Cc}\t\r\n]/u.test(text)) return ODD;
  // Metabase itself fills these in or leaves them out, in strings and comments too.
  if (/\{\{|\[\[/.test(text)) return 'has {{ or [[, which Metabase fills in or leaves out';
  return scan(text, 0);
}

function scan(text: string, base: number): SqlToken[] | string {
  const tokens: SqlToken[] = [];
  let depth = base;
  let i = 0;
  const match = (re: RegExp): string | null => {
    re.lastIndex = i;
    return re.exec(text)?.[0] ?? null;
  };
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (/[ \t\r\n]/.test(ch)) {
      i++;
    } else if (ch === "'" || ch === '"') {
      const end = quoteEnd(text, i);
      if (typeof end === 'string') return end;
      const inside = text.slice(i + 1, end - 1);
      if (ch === "'") tokens.push({ kind: 'string', text: '', depth });
      else if (/\p{C}/u.test(inside)) return ODD;
      else tokens.push({ kind: 'ident', text: inside.replace(/""/g, '"').toUpperCase(), depth });
      i = end;
    } else if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      const name = text.slice(i + 1, end);
      if (end < 0 || text[end + 1] === '`' || !BACKTICK_NAME.test(name)) return differs('a name in backticks with quotes, brackets or other signs in it');
      if (/\p{C}/u.test(name)) return ODD;
      tokens.push({ kind: 'ident', text: name.toUpperCase(), depth });
      i = end + 1;
    } else if (ch === '[') {
      const end = text.indexOf(']', i + 1);
      const inside = text.slice(i + 1, end);
      if (end < 0 || text[end + 1] === ']' || !BRACKETS.test(inside) || inside.includes('--')) return differs('square brackets with quotes or other signs in them');
      if (BRACKET_NAME.test(inside)) tokens.push({ kind: 'ident', text: inside.toUpperCase(), depth });
      else {
        // What it holds is code where this is a list, so the calls in it count.
        const list = scan(inside, depth + 1);
        if (typeof list === 'string') return list;
        if (!list.some((t) => t.kind === 'word' && t.text === 'SELECT')) for (const t of list) if (CHANGES.has(t.text)) t.kind = 'ident';
        tokens.push({ kind: 'punct', text: '[', depth }, ...list, { kind: 'punct', text: ']', depth });
      }
      i = end + 1;
    } else if (ch === '-' && next === '-') {
      if (i + 2 < text.length && !/[ \t\r\n]/.test(text[i + 2])) return differs('-- without a space after it');
      const end = text.indexOf('\n', i);
      // Spark goes on with the comment on the next line after a backslash.
      if (text.slice(i, end < 0 ? undefined : end).includes('\\')) return differs('a backslash in a comment');
      i = end < 0 ? text.length : end + 1;
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const inside = text.slice(i + 2, end);
      // Up to the star of its end: in `/* /*/` that star opens another one first.
      if (end < 0 || text.slice(i + 2, end + 1).includes('/*')) return differs('a comment that is not closed or that holds another');
      if (/^[a-z]!/i.test(inside) || !(COMMENT_START.test(inside) || PLAIN_HINT.test(inside))) return differs('a comment that some databases run');
      i = end + 2;
    } else if (ch === '/' && next === '/') {
      return differs('a //');
    } else if (/[0-9]/.test(ch)) {
      const number = match(NUMBER) ?? ch;
      i += number.length;
      // `1DROP` is two words to some, and MySQL reads `1.e--` its own way.
      if (/[\p{L}\p{N}_$.]/u.test(text[i] ?? '')) return differs('a number that runs into what follows');
      tokens.push({ kind: 'punct', text: '0', depth });
    } else {
      const word = match(WORD);
      if (word) {
        i += word.length;
        // Some engines take a letter for the plain one it stands for, such as the long s of SLEEP.
        if (word.normalize('NFKC') !== word.normalize('NFC')) return ODD;
        // Two of them can make a $tag$ of a string.
        if (text[i] === '$') return differs('a $');
        if (text[i] === "'") {
          if (TYPE_PREFIX.test(word.toUpperCase())) tokens.push({ kind: 'word', text: word.toUpperCase(), depth });
          else if (!STRING_PREFIX.test(word.toUpperCase())) return `${differs(`${word} right before a string`)}. Put a space between them`;
        } else tokens.push({ kind: 'word', text: word.toUpperCase(), depth });
        // U&"…" spells a name with escapes of its own.
        if (/^u$/i.test(word) && /^&['"]/.test(text.slice(i, i + 2))) return differs('a string or a name that starts with U&');
      } else if (/[(),.;:=<>!+*%&|^~?@/-]/.test(ch)) {
        if (ch === ')') depth = Math.max(base, depth - 1);
        tokens.push({ kind: 'punct', text: ch, depth });
        if (ch === '(') depth++;
        i++;
      } else return /[ -~]/.test(ch) ? differs(`a ${ch}`) : ODD;
    }
  }
  return tokens;
}

/** The index after the string or name that opens at `at`, or what is wrong with it. */
function quoteEnd(text: string, at: number): number | string {
  const quote = text[at];
  if (text.startsWith(quote.repeat(3), at)) return 'has three quotes in a row, which some databases take for the start of a longer string';
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') return differs('a backslash in quotes');
    if (text[i] !== quote) continue;
    if (text[i + 1] !== quote) return i + 1;
    if (text[i + 2] === quote) return 'has three quotes in a row, which some databases take for the start of a longer string';
    i++;
  }
  return 'has a quote that is not closed';
}
