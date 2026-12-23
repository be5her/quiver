import { JSON_PATH_KEY, jsonTypeOf, type JsonPathSegment } from './json-path';

/** One way to go on with a JSON path: put `insert` in place of the text from `from` to `to`. */
export interface JsonPathSuggestion {
  /** What to show in a list, e.g. `items`, `['odd key']` or `[*]`. */
  label: string;
  insert: string;
  from: number;
  to: number;
  /** What is there: the types found (`string | null`), or what a wildcard selects. */
  detail: string;
}

export interface JsonPathSuggestions {
  items: JsonPathSuggestion[];
  /** Not everything that fits is listed: there is more than the limit, or the document was too big to look through. */
  more: boolean;
  /** The search stopped before it had seen everything, so a better match may be missing: nothing should be picked by default. */
  exhausted: boolean;
  /** What is typed already names something, so going on is optional and nothing should be picked by default. */
  complete: boolean;
}

/** Nodes and keys looked at for one list, at most, so typing stays smooth on a response of many MB. */
export const MAX_JSON_PATH_SUGGEST_VISITS = 50_000;
/** Suggestions in one list, at most. */
export const MAX_JSON_PATH_SUGGESTIONS = 100;

/** A key longer than this is left out: nobody completes it by hand, and a list of keys of many KB each would freeze the window. */
export const MAX_JSON_PATH_SUGGEST_KEY = 500;
/** A path longer than this gets no suggestions. */
const MAX_PATH = 10_000;

/** Items of a long array or object taken at a time when looking at any depth. */
const CHUNK = 100;

const NONE: JsonPathSuggestions = { items: [], more: false, exhausted: false, complete: false };

/** The step the caret is in, which a suggestion replaces. */
interface OpenStep {
  /** `.name` or a bare first `name`, `[raw` or `['quoted`. */
  kind: 'name' | 'bracket' | 'quoted';
  /** Where the step starts, its dots or bracket included. */
  start: number;
  deep: boolean;
  /** The first key of a path written without `$`: it has no dot. */
  bare: boolean;
  /** What is typed of the key or index, unescaped. */
  prefix: string;
  quote: string;
}

/**
 * The steps finished before the caret and the one it is in (none right after `$`, a `]` or a `*`).
 * Null when the text cannot be read up to there, so there is nothing to suggest.
 */
function readSteps(head: string): { segments: JsonPathSegment[]; open: OpenStep | null } | null {
  const segments: JsonPathSegment[] = [];
  const end = head.length;
  let at = head.length - head.trimStart().length;
  let bare = false;
  if (head[at] === '$') {
    // `$re` is no path, but may be the start of a key such as `$ref`.
    if (at + 1 < end && !'.['.includes(head[at + 1])) bare = true;
    else at++;
  } else if (at < end && !'.['.includes(head[at])) {
    bare = true;
  }
  while (at < end) {
    const start = at;
    const deep = !bare && head.startsWith('..', at);
    if (!bare) at += deep ? 2 : head[at] === '.' ? 1 : 0;
    const dotted = at > start;

    if (head[at] === '[' && (deep || !dotted)) {
      const quoted = /^\[(['"])((?:\\[\s\S]|(?!\1)[^\\])*)(\1?)(\]?)/.exec(head.slice(at));
      if (quoted) {
        const [whole, quote, raw, closed, bracket] = quoted;
        const key = raw.replace(/\\([\s\S])/g, '$1');
        at += whole.length;
        if (closed && bracket) segments.push({ kind: deep ? 'deep' : 'key', key });
        else return at === end ? { segments, open: { kind: 'quoted', start, deep, bare, prefix: key, quote } } : null;
        continue;
      }
      const close = head.indexOf(']', at);
      const inner = head.slice(at + 1, close < 0 ? end : close).trim();
      if (close < 0) return { segments, open: { kind: 'bracket', start, deep, bare, prefix: inner, quote: "'" } };
      if (inner === '*') segments.push(deep ? { kind: 'deep', key: null } : { kind: 'wildcard' });
      else if (/^-?\d+$/.test(inner) && !deep) segments.push({ kind: 'index', index: Number(inner) });
      else return null;
      at = close + 1;
      continue;
    }

    if (!dotted && !bare) return null;
    const from = at;
    while (at < end && !'.['.includes(head[at])) at++;
    const name = head.slice(from, at);
    if (name === '*') segments.push(deep ? { kind: 'deep', key: null } : { kind: 'wildcard' });
    else if (at === end) return { segments, open: { kind: 'name', start, deep, bare, prefix: name, quote: "'" } };
    else if (JSON_PATH_KEY.test(name) && !(bare && name.startsWith('$'))) segments.push({ kind: deep ? 'deep' : 'key', key: name });
    else return null;
    bare = false;
  }
  return { segments, open: null };
}

/** How much of the text after the caret still belongs to the step it is in. */
function restOfStep(rest: string, open: OpenStep): number {
  const length = (pattern: RegExp) => pattern.exec(rest)?.[0].length ?? 0;
  if (open.kind === 'name') return (/^[^.[]*/.exec(rest)?.[0] ?? '').trimEnd().length;
  if (open.kind === 'quoted') {
    const { quote } = open;
    return length(new RegExp(`^(?:\\\\[\\s\\S]|[^\\\\${quote}])*${quote}\\]`)) || length(new RegExp(`^${quote}?\\]?`));
  }
  // To the bracket that closes it, whatever is in between (`[with.dot]` was typed without quotes), unless another opens first.
  return length(/^\s*(['"])(?:\\[\s\S]|(?!\1)[^\\])*\1\s*\]/) || length(/^[^[\]]*\]/) || length(/^[-*\w]*/);
}

type Container = Record<string, unknown> | unknown[];

function isContainer(value: unknown): value is Container {
  return value !== null && typeof value === 'object';
}

/** The keys of large objects, listed once per document: doing it on every keystroke is what takes long, not going through them. */
const largeKeys = new WeakMap<object, string[]>();
const LARGE = 1000;

function keysOf(node: Record<string, unknown>): string[] {
  const known = largeKeys.get(node);
  if (known) return known;
  const keys = Object.keys(node);
  if (keys.length > LARGE) largeKeys.set(node, keys);
  return keys;
}

/** Goes through a document within a budget of nodes and keys; what lies past it is left out. */
class Walker {
  private left = MAX_JSON_PATH_SUGGEST_VISITS;

  get exhausted(): boolean {
    return this.left <= 0;
  }

  /** Each key (or index) and value of a container, until the budget is spent. */
  each(node: Container, visit: (value: unknown, key: string | number) => void): void {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && this.left-- > 0; i++) visit(node[i], i);
    } else {
      for (const key of keysOf(node)) {
        if (this.left-- <= 0) return;
        visit(node[key], key);
      }
    }
  }

  /**
   * The container and every one in it, the shallow ones first, each once per `seen`. A long one is gone into a
   * chunk at a time, taking turns with the rest, so listing it does not spend what looking into its items needs.
   */
  within(root: Container, seen: Set<Container>, visit: (node: Container) => void): void {
    const queue: { node: Container; from: number }[] = [{ node: root, from: 0 }];
    for (let i = 0; i < queue.length && !this.exhausted; i++) {
      const { node, from } = queue[i];
      if (!from) {
        if (seen.has(node)) continue;
        seen.add(node);
        visit(node);
        if (this.exhausted) return;
      }
      const keys = Array.isArray(node) ? null : keysOf(node);
      const length = keys ? keys.length : (node as unknown[]).length;
      // Listing the keys of an object is work too, however few of them are looked at.
      if (keys && !from) this.left -= Math.floor(length / CHUNK);
      const to = Math.min(from + CHUNK, length);
      for (let at = from; at < to && this.left-- > 0; at++) {
        const value = keys ? (node as Record<string, unknown>)[keys[at]] : (node as unknown[])[at];
        if (isContainer(value)) queue.push({ node: value, from: 0 });
      }
      if (to < length) queue.push({ node, from: to });
    }
  }

  /**
   * Hands over the containers the path selects (nothing goes on from a plain value) one by one as they are
   * found, so a wildcard over a huge array still leaves budget to look into its first items.
   */
  select(root: unknown, segments: JsonPathSegment[], found: (node: Container) => void): void {
    const seen = segments.map(() => new Set<Container>());
    const go = (value: unknown, at: number): void => {
      if (!isContainer(value) || this.exhausted) return;
      const segment = segments[at];
      if (!segment) return found(value);
      switch (segment.kind) {
        case 'key':
          if (!Array.isArray(value) && Object.hasOwn(value, segment.key)) go(value[segment.key], at + 1);
          break;
        case 'index':
          if (Array.isArray(value)) go(value.at(segment.index), at + 1);
          break;
        case 'wildcard':
          this.each(value, (child) => go(child, at + 1));
          break;
        case 'deep': {
          const { key } = segment;
          this.within(value, seen[at], (node) => {
            if (key === null) {
              if (node !== value) go(node, at + 1);
            } else if (!Array.isArray(node) && Object.hasOwn(node, key)) {
              go(node[key], at + 1);
            }
          });
          break;
        }
      }
    };
    go(root, 0);
  }
}

/** How well a key answers what is typed: 0 the key itself, 1 it starts with it, 2 it holds it, null not at all. */
function rank(key: string, typed: string, typedLower: string): number | null {
  if (!typed) return 1;
  if (key === typed) return 0;
  const at = key.toLowerCase().indexOf(typedLower);
  return at < 0 ? null : at === 0 ? 1 : 2;
}

interface Found {
  /** Matching keys with their types, the best matches first and otherwise as the document has them. */
  keys: { key: string; detail: string; rank: number }[];
  /** The longest array selected, whose indexes are the ones that exist. */
  array: unknown[] | null;
  /** Something is selected that `[*]` gives values of. */
  filled: boolean;
  exhausted: boolean;
  /** Keys that fit were left out: too long, or more than a list shows. */
  skipped: boolean;
}

/** What the path leads to: the union of the keys of every object it selects (or, `deep`, holds), and the arrays. */
function look(root: unknown, segments: JsonPathSegment[], typed: string, deep: boolean): Found {
  const walker = new Walker();
  const keys = new Map<string, { rank: number; types: Set<string> }>();
  const lower = typed.toLowerCase();
  let array: unknown[] | null = null;
  let filled = false;
  let skipped = false;
  const take = (node: Container): void => {
    if (Array.isArray(node)) {
      if (node.length > (array?.length ?? 0)) array = node;
      if (node.length) filled = true;
      return;
    }
    walker.each(node, (value, name) => {
      filled = true;
      const key = String(name);
      if (key.length > MAX_JSON_PATH_SUGGEST_KEY) {
        skipped = true;
        return;
      }
      const known = keys.get(key);
      if (known) {
        known.types.add(jsonTypeOf(value));
        return;
      }
      const score = rank(key, typed, lower);
      // A path is one line of text, so a key with a line break in it cannot be written.
      if (score !== null && !/[\r\n]/.test(key)) keys.set(key, { rank: score, types: new Set([jsonTypeOf(value)]) });
    });
  };
  const seen = new Set<Container>();
  walker.select(root, segments, (node) => (deep ? walker.within(node, seen, take) : take(node)));
  const sorted = [...keys].sort(([, a], [, b]) => a.rank - b.rank);
  // One more than is listed, and one for what is typed already, which is not offered again.
  const shown = sorted.slice(0, MAX_JSON_PATH_SUGGESTIONS + 2);
  return {
    keys: shown.map(([key, { rank, types }]) => ({ key, rank, detail: [...types].join(' | ') })),
    array,
    filled,
    exhausted: walker.exhausted,
    skipped: skipped || shown.length < sorted.length,
  };
}

/** The indexes of an array of this length that start with what is typed (`1` also gives 10 to 19), a few at most. */
function indexesLike(typed: string, length: number, limit: number): number[] {
  const parts = /^(-?)(\d*)$/.exec(typed);
  if (!parts) return [];
  const negative = parts[1] === '-';
  const min = negative ? 1 : 0;
  const max = negative ? length : length - 1;
  const out: number[] = [];
  const add = (from: number, to: number) => {
    for (let n = Math.max(from, min); n <= Math.min(to, max) && out.length < limit; n++) out.push(negative ? -n : n);
  };
  const digits = parts[2];
  if (!digits) add(min, max);
  else if (digits === '0') add(0, 0);
  else if (!digits.startsWith('0')) for (let n = Number(digits), scale = 1; n * scale <= max && out.length < limit; scale *= 10) add(n * scale, n * scale + scale - 1);
  return out;
}

function quoted(key: string, quote = "'"): string {
  return `[${quote}${key.replace(/[\\'"]/g, (c) => (c === '\\' || c === quote ? `\\${c}` : c))}${quote}]`;
}

/** A step as a list shows it: characters that are invisible or reorder the text around them are written out, so no two keys look the same. */
function shownStep(insert: string): string {
  // eslint-disable-next-line no-control-regex
  return insert.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

type Step = Pick<JsonPathSuggestion, 'insert' | 'detail'>;

const EVERY = 'every value';

/** The steps that can follow a finished path. */
function nextSteps(found: Found): Step[] {
  const { array } = found;
  const steps: Step[] = [];
  if (array?.length) {
    steps.push({ insert: '[*]', detail: EVERY }, { insert: '[0]', detail: jsonTypeOf(array[0]) });
    if (array.length > 1) steps.push({ insert: '[-1]', detail: jsonTypeOf(array[array.length - 1]) });
  }
  for (const { key, detail } of found.keys) steps.push({ insert: JSON_PATH_KEY.test(key) ? `.${key}` : quoted(key), detail });
  return steps;
}

/** What can stand in place of the step the caret is in. */
function replacements(found: Found, open: OpenStep): Step[] {
  const dots = open.deep ? '..' : '';
  if (open.kind === 'name') {
    const name = (key: string) => {
      if (!JSON_PATH_KEY.test(key)) return dots + quoted(key);
      // Without the `$.`, a first key that starts with `$` would be read as the root.
      if (open.bare) return key.startsWith('$') ? `$.${key}` : key;
      return `${dots || '.'}${key}`;
    };
    const steps = found.keys.map(({ key, detail }) => ({ insert: name(key), detail }));
    // A dot after an array leads nowhere: offer its items in place of the dot.
    return !open.prefix && !open.deep ? [...nextSteps({ ...found, keys: [] }), ...steps] : steps;
  }
  const keys = found.keys.map(({ key, detail }) => ({ insert: dots + quoted(key, open.quote), detail }));
  if (open.kind === 'quoted') return keys;
  const every = found.filled && (!open.prefix || open.prefix === '*') ? [{ insert: `${dots}[*]`, detail: EVERY }] : [];
  const { array } = found;
  if (!array || open.deep) return [...keys, ...every];
  const indexes = indexesLike(open.prefix, array.length, MAX_JSON_PATH_SUGGESTIONS + 1);
  return [...every, ...indexes.map((i) => ({ insert: `[${i}]`, detail: jsonTypeOf(array.at(i)) })), ...keys];
}

/**
 * How a JSON path being typed can go on, from what the document holds: the keys, indexes and wildcards that lead
 * somewhere at the caret. Takes every form `parseJsonPath` does, the leading `$` left out included, and each
 * suggestion put in place reads back as a path. Looks at MAX_JSON_PATH_SUGGEST_VISITS nodes at most.
 */
export function suggestJsonPath(root: unknown, text: string, caret: number): JsonPathSuggestions {
  if (text.length > MAX_PATH) return NONE;
  const cut = (items: JsonPathSuggestion[], found: Pick<Found, 'exhausted' | 'skipped'>[], complete: boolean): JsonPathSuggestions => {
    const exhausted = found.some((f) => f.exhausted);
    return { items: items.slice(0, MAX_JSON_PATH_SUGGESTIONS), more: exhausted || found.some((f) => f.skipped) || items.length > MAX_JSON_PATH_SUGGESTIONS, exhausted, complete };
  };

  if (!text.trim()) {
    const found = look(root, [], '', false);
    const items = nextSteps(found).map(({ insert, detail }) => ({ label: `$${shownStep(insert)}`, insert: `$${insert}`, from: 0, to: text.length, detail }));
    return cut(items, [found], false);
  }

  const head = text.slice(0, caret);
  const rest = text.slice(caret);
  const steps = readSteps(head);
  if (!steps) return NONE;
  const { segments, open } = steps;
  const following = (path: JsonPathSegment[]) => {
    const found = look(root, path, '', false);
    return { found, items: nextSteps(found).map(({ insert, detail }) => ({ label: shownStep(insert), insert, from: caret, to: caret, detail })) };
  };

  if (!open) {
    // Between two finished steps there is nothing to add; before the first one nothing is typed yet.
    if (rest.trim() || !head.trim()) return NONE;
    const next = following(segments);
    return cut(next.items, [next.found], true);
  }

  const to = caret + restOfStep(rest, open);
  const found = look(root, segments, open.prefix, open.deep);
  const written = text.slice(open.start, to);
  const complete = replacements({ ...found, keys: found.keys.filter((k) => k.rank === 0) }, open).some((s) => s.insert === written);
  // With a whole key typed, only longer ones are still of interest, and what comes after it.
  const relevant = complete ? { ...found, keys: found.keys.filter((k) => k.rank < 2) } : found;
  const items = replacements(relevant, open)
    .filter((s) => s.insert !== written)
    .map(({ insert, detail }) => ({ label: shownStep(insert.replace(/^\.+/, '')), insert, from: open.start, to, detail }));
  if (!complete || open.kind !== 'name' || rest.trim()) return cut(items, [found], complete);
  const next = following([...segments, { kind: open.deep ? 'deep' : 'key', key: open.prefix }]);
  return cut([...items, ...next.items], [found, next.found], true);
}
