import axios, { AxiosInstance, AxiosAdapter } from 'axios';
import https from 'https';
import { Semaphore } from './util/semaphore.js';
import { countWords, stripHtml } from './util/word-count.js';
import { htmlSnippetToText } from './util/html-text.js';
import { BookStackRateLimitError, rateLimitedAdapter } from './util/rate-limit.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_IMAGE_BYTES, readImageSource } from './image-source.js';
import { PublicError, logSafeError, safeError, safeErrorDetails } from './util/safe-errors.js';

// BookStack resolves {created_by:X}/{updated_by:X}/{owned_by:X} by user SLUG, with 'me'
// as a shortcut for the token's own user, and silently SKIPS the filter when X matches no
// user's slug — the query falls back to unfiltered results, which is a confusing footgun
// (SearchRunner::filterCreatedBy et al. look users up by slug only). A numeric user ID is
// the classic way to hit it, so reject that form up front and point the caller at
// find_users for the slug. BookStack's negated form, -{created_by:X}, looks the user up
// the same way and is skipped the same way, so it gets the same check, quoted as written.
// BookStack trims the value before the lookup, so {created_by: 5} is checked as 5.
// PHP's trim() removes NUL as well as white space, so the checks below read both as
// padding. It compares the value with 'me' before trimming it, though, and exactly, so
// {created_by: me} and {created_by:ME} look 'me' up as a user slug instead of meaning the
// token's own user. With no value, {created_by} or {created_by:}, it looks up the empty
// slug and finds no one. Both forms are refused too.
//
// SearchRunner finds a filter's handler with Str::camel('filter_' . name) and
// method_exists, and PHP method names ignore case, so '-', '_', whitespace and case in
// the name do not matter: {CREATED_BY:5}, { created_by:5} and {createdBy:5} all run
// filterCreatedBy. The name is everything before the first ':' (FilterSearchOption).
// There is no '!' negation: {!created_by:X} names no handler, so BookStack ignores it
// and the search runs unfiltered whatever X is.
const USER_FILTERS = new Map([
  ['createdby', 'created_by'],
  ['updatedby', 'updated_by'],
  ['ownedby', 'owned_by']
]);

// SearchOptions::addOptionsFromString reads a query in three passes, each removing what
// it matched before the next runs: "exact phrases", then [tags], then {filters}. So
// '"{created_by:5}"' is a phrase and '[{created_by:5}]' a tag, and neither filters
// anything. The scanners below follow its patterns, one pass over the text each, so
// they take time in step with the query's length:
//   phrases  -?"((?:\\.|[^"\\])*)"   a backslash escapes the next character
//   tags     -?\[(.*?)\]
//   filters  -?\{(.*?)\}
// PHP's '.' matches anything but a line feed, so a tag or filter ends at the first
// closing bracket on its line, and a backslash before a line feed escapes nothing. A
// phrase can run over line breaks.

/** The query with BookStack's exact phrases taken out. */
function removeExactPhrases(query: string): string {
  let rest = '';
  let copied = 0;
  let start = -1; // the opening quote of the phrase being read
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (start < 0) {
      if (c === '"') start = i;
    } else if (c === '"') {
      const from = start > copied && query[start - 1] === '-' ? start - 1 : start;
      rest += query.slice(copied, from);
      copied = i + 1;
      start = -1;
    } else if (c === '\\') {
      // A backslash before a line feed, or at the end, leaves the phrase unclosed. A
      // quote escaped inside it would start a phrase that reads on from the same place
      // and stops here too, so the next phrase can only start after i.
      if (i + 1 < query.length && query[i + 1] !== '\n') i++;
      else start = -1;
    }
  }
  return rest + query.slice(copied);
}

/** BookStack's -?<open>(.*?)<close> matches in the query, and the query without them. */
function takeBracketed(query: string, open: string, close: string): {
  matches: Array<{ text: string; inner: string }>;
  rest: string;
} {
  const matches: Array<{ text: string; inner: string }> = [];
  let rest = '';
  let copied = 0;
  let start = -1; // the first opening bracket on this line not yet closed
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (start < 0) {
      if (c === open) start = i;
    } else if (c === close) {
      const from = start > copied && query[start - 1] === '-' ? start - 1 : start;
      matches.push({ text: query.slice(from, i + 1), inner: query.slice(start + 1, i) });
      rest += query.slice(copied, from);
      copied = i + 1;
      start = -1;
    } else if (c === '\n') {
      start = -1;
    }
  }
  return { matches, rest: rest + query.slice(copied) };
}

/** The {filters} BookStack applies from a search query, as written in it. */
function searchFilters(query: string): Array<{ filter: string; name: string; value: string }> {
  const withoutTags = takeBracketed(removeExactPhrases(query), '[', ']').rest;
  return takeBracketed(withoutTags, '{', '}').matches.map(({ text, inner }) => {
    const colon = inner.indexOf(':');
    return colon < 0
      ? { filter: text, name: inner, value: '' }
      : { filter: text, name: inner.slice(0, colon), value: inner.slice(colon + 1) };
  });
}

function validateUserIdFilters(query: string): void {
  for (const { filter, name, value } of searchFilters(query)) {
    const bang = /^\s*!/.test(name);
    const canonical = USER_FILTERS.get(name.replace(/^\s*!/, '').replace(/[-_\s]/g, '').toLowerCase());
    if (!canonical) continue;
    if (bang) {
      throw new PublicError(
        `Search filter ${filter} has no effect: BookStack has no '!' negation and ignores the ` +
        `filter, so the search would run unfiltered. To exclude a user's content, use ` +
        `-{${canonical}:...} with the user's slug or 'me'.`
      );
    }
    if (/^[\s\0]*$/.test(value)) {
      throw new PublicError(
        `Search filter ${filter} names no user: BookStack skips an author filter without a ` +
        `value and returns unfiltered results. Give a user slug or 'me', as in {${canonical}:me}.`
      );
    }
    if (value !== 'me' && /^[\s\0]*me[\s\0]*$/i.test(value)) {
      throw new PublicError(
        `Search filter ${filter} does not mean the token's own user: BookStack reads 'me' only ` +
        `when it is written exactly so, in lower case with no spaces, as in {${canonical}:me}. ` +
        `Otherwise it looks the value up as a user slug and returns unfiltered results when no ` +
        `user has it.`
      );
    }
    if (/^[\s\0]*\d+[\s\0]*$/.test(value)) {
      throw new PublicError(
        `Search filter ${filter} takes a user slug or 'me', not a numeric user ID — ` +
        `BookStack resolves these filters by slug and silently returns unfiltered results for ` +
        `unmatched values. Use the find_users tool to look up a user's slug by name or email.`
      );
    }
  }
}

// BookStack's /api/search validates `count` as an integer from 1 to 100 and pages with a
// 1-based `page` parameter; a larger count is rejected with HTTP 422 and an `offset`
// parameter is ignored. Windows that do not fit one BookStack page are read as several.
//
// Before v25.11, BookStack runs a search once per content type, pages each type's results
// separately and merges the pages, so one page can hold up to `count` results of each type
// and its pages do not split one ranked list. The results carry no score to re-rank them by,
// so on those versions a search across types is windowed per type (see searchWindow).
const SEARCH_PAGE_MAX = 100;
const SEARCH_DEFAULT_COUNT = 20;
const SEARCH_MAX_COUNT = 500;
// BookStack before v26.09 cannot search within a book, so there a book filter is applied
// here to at most this many top-ranked wiki-wide results; lower-ranked matches in the book
// are not seen. From v26.09, GET /search/book/{id} searches the book itself.
const BOOK_FILTER_SCAN_LIMIT = 500;
// A search query travels in the URL of a GET request, which web servers commonly refuse
// beyond about 8 KB, so a longer query cannot work. Refusing it up front also bounds the
// time spent reading the query here, before BookStack is called.
export const SEARCH_QUERY_MAX_LENGTH = 2000;
// The most characters of text a search result's content_preview keeps, not counting the
// "..." that marks each cut. BookStack's own preview is about 260 characters of text around
// the matched terms, sent as HTML; the cut keeps the first matched term.
const SEARCH_PREVIEW_MAX_CHARS = 200;

function checkSearchQueryLength(query: string): void {
  if (query.length > SEARCH_QUERY_MAX_LENGTH) {
    throw new PublicError(
      `The search query is ${query.length} characters long; the limit is ${SEARCH_QUERY_MAX_LENGTH}. ` +
      `Use fewer, more specific terms.`
    );
  }
}

// How the content of a {book_id:...} term starts.
const BOOK_ID_TERM_HEAD = /^\s*(!\s*)?book_id\s*:/i;

// BookStack splits a filter term at its first `:` and keeps the name and value as written,
// so only a term named exactly `type` chooses types. It splits the value at `|`, searches
// the content types named exactly, skips any other name, and uses the last such term in
// the query. A `-` before the term does not exclude: its types are still searched.
const CONTENT_TYPES = new Set(['bookshelf', 'book', 'chapter', 'page']);
// Books and shelves have no book_id, so a book filter can never keep them.
const OUTSIDE_BOOK_TYPES = new Set(['bookshelf', 'book']);

// BookStack's SearchOptions reads a query in three passes, each over what the one before
// left: it takes out every quoted phrase, then every [tag], then every {filter}, matching
//   -?"((?:\\.|[^"\\])*)"     -?\[(.*?)\]     -?\{(.*?)\}
// leftmost first. PHP's `.` matches any character except a line feed. The functions below
// find the same matches, each reading the text once.

/** A match as [start, end), with the `-` before it if there is one. */
type Span = [number, number];

/**
 * Reads the phrase opened by the quote at `open`. `close` is the quote that closes it, or
 * -1. A backslash escapes the next character, except a line feed: a backslash at the end
 * or before a line feed leaves the phrase unclosed, and `stop` is where reading ended.
 * Any quote between `open` and `stop` was escaped, so no phrase can open there either.
 */
function readPhrase(text: string, open: number): { close: number; stop: number } {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '"') return { close: i, stop: i };
    if (text[i] !== '\\') continue;
    if (i + 1 === text.length || text[i + 1] === '\n') return { close: -1, stop: i };
    i++;
  }
  return { close: -1, stop: text.length };
}

/** The quoted phrases BookStack finds in `text`. */
function phraseSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    const { close, stop } = readPhrase(text, i);
    if (close < 0) {
      i = stop;
      continue;
    }
    spans.push([text[i - 1] === '-' ? i - 1 : i, close + 1]);
    i = close;
  }
  return spans;
}

/**
 * The [tags] or {filters} BookStack finds in `text`: each runs from an opening character
 * to the first closing one after it, unless a line feed comes first.
 */
function bracketSpans(text: string, open: string, close: string): Span[] {
  const spans: Span[] = [];
  // The next closing character and line feed. Each is looked for again only once passed.
  let nextClose = -1;
  let nextBreak = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== open) continue;
    if (nextClose < i) {
      nextClose = text.indexOf(close, i + 1);
      if (nextClose < 0) break;
    }
    if (nextBreak < i) {
      nextBreak = text.indexOf('\n', i + 1);
      if (nextBreak < 0) nextBreak = text.length;
    }
    if (nextBreak < nextClose) {
      // Every opening character before the line feed fails the same way.
      i = nextBreak;
      continue;
    }
    spans.push([text[i - 1] === '-' ? i - 1 : i, nextClose + 1]);
    i = nextClose;
  }
  return spans;
}

/** `text` without `spans`, with the position in the query of each character left. */
function withoutSpans(text: string, at: number[], spans: Span[]): { text: string; at: number[] } {
  const pieces: string[] = [];
  const restAt: number[] = [];
  let from = 0;
  for (const [start, end] of [...spans, [text.length, text.length]]) {
    pieces.push(text.slice(from, start));
    for (let i = from; i < start; i++) restAt.push(at[i]);
    from = end;
  }
  return { text: pieces.join(''), at: restAt };
}

/**
 * BookStack's search silently ignores a {book_id:N} term and searches the whole wiki.
 * Take such terms out of the query and return them as the book to filter on, so the
 * caller's intent is applied rather than dropped. A book_id parameter and the query
 * must agree on the book.
 *
 * With a book to filter on, the {type:...} term BookStack applies is fitted to it: books
 * and shelves never belong to a book, so a term naming only those is refused, and they
 * are dropped from one that also names pages or chapters, where they would use up the scan.
 *
 * The query is read the way BookStack reads it, so a {...} that BookStack does not read as
 * a filter, such as one inside a phrase, a tag or another {...}, is left alone. Each pass
 * reads the query once, so the time taken grows only in step with its length. The rest of
 * the query is kept as written, except that once a book term is removed, runs of spaces
 * outside phrases, tags and filters are closed up and spaces at either end dropped.
 *
 * `typeTerm` says whether the query has a {type:...} term that BookStack applies, so the
 * caller can tell when the query chooses its own content types.
 */
export function resolveBookScope(query: string, bookId?: number): { query: string; bookId?: number; typeTerm: boolean } {
  const ids = new Set<number>();
  if (bookId !== undefined) ids.add(bookId);
  // Marks the query's characters that are in a phrase, tag or filter.
  const inTerm = new Uint8Array(query.length);
  // Marks characters to leave out: 1 for part of a type term, 2 for a book term.
  const drop = new Uint8Array(query.length);

  let text = query;
  let at = Array.from({ length: query.length }, (_, i) => i);
  for (const spans of [phraseSpans, (rest: string) => bracketSpans(rest, '[', ']')]) {
    const found = spans(text);
    for (const [start, end] of found) for (let i = start; i < end; i++) inTerm[at[i]] = 1;
    ({ text, at } = withoutSpans(text, at, found));
  }

  // The last {type:...} term, which BookStack applies, as BookStack reads it.
  let typeTerm: { term: string; valueStart: number; valueEnd: number } | undefined;
  let removed = false;
  for (const [start, end] of bracketSpans(text, '{', '}')) {
    for (let i = start; i < end; i++) inTerm[at[i]] = 1;
    const term = text.slice(start, end);
    const dash = term[0] === '-';
    const contentStart = start + (dash ? 2 : 1);
    const content = text.slice(contentStart, end - 1);
    const colon = content.indexOf(':');
    if ((colon < 0 ? content : content.slice(0, colon)) === 'type') {
      typeTerm = { term, valueStart: colon < 0 ? end - 1 : contentStart + colon + 1, valueEnd: end - 1 };
      continue;
    }
    const head = BOOK_ID_TERM_HEAD.exec(content);
    if (!head) continue;
    const shown = term.slice(0, 40);
    if (dash || head[1]) {
      throw new PublicError(
        `Search term ${shown} would exclude a book, which BookStack search cannot do. ` +
        `Remove it, or search one book with book_id.`
      );
    }
    const id = content.slice(head[0].length).trim();
    if (!/^\d+$/.test(id) || Number(id) < 1) {
      throw new PublicError(`Search term ${shown} needs one numeric book ID, for example {book_id:12}.`);
    }
    ids.add(Number(id));
    for (let i = start; i < end; i++) drop[at[i]] = 2;
    removed = true;
  }

  if (ids.size > 1) {
    throw new PublicError(
      `The search names different books (${[...ids].join(', ')}) through book_id and {book_id:...} terms. ` +
      `A search can be limited to one book.`
    );
  }
  const [scoped] = ids;
  const hasTypeTerm = typeTerm !== undefined;
  let narrowed = false;
  if (scoped !== undefined && typeTerm !== undefined) {
    const { term, valueStart, valueEnd } = typeTerm;
    for (const i of fitTypeTermToBook(term, text.slice(valueStart, valueEnd))) {
      drop[at[valueStart + i]] = 1;
      narrowed = true;
    }
  }
  if (!removed && !narrowed) return { query, bookId: scoped, typeTerm: hasTypeTerm };
  // A removed book term counts as a space. Once one is removed, runs of spaces outside
  // phrases, tags and filters are closed up, and spaces at either end dropped. Nothing
  // else is touched: BookStack splits terms at spaces, but a line feed, for one, can change
  // how it reads a phrase, tag or filter.
  const kept: string[] = [];
  let space = false;
  for (let i = 0; i < query.length; i++) {
    if (drop[i] === 1) continue;
    if (drop[i] === 2 || (removed && query[i] === ' ' && !inTerm[i])) {
      space = true;
      continue;
    }
    if (space && kept.length > 0) kept.push(' ');
    space = false;
    kept.push(query[i]);
  }
  return { query: kept.join(''), bookId: scoped, typeTerm: hasTypeTerm };
}

/**
 * Fits a {type:...} term to a book filter. A term whose content types are all books or
 * shelves is refused. Books and shelves are dropped from one that also names pages or
 * chapters: returns the positions in `value` to leave out, those names and a `|` by each.
 */
function fitTypeTermToBook(term: string, value: string): number[] {
  const named = value.split('|');
  const searched = named.filter((type) => CONTENT_TYPES.has(type));
  if (searched.length > 0 && searched.every((type) => OUTSIDE_BOOK_TYPES.has(type))) {
    throw new PublicError(
      `Search term ${term.slice(0, 40)} cannot be combined with book_id: only pages and chapters belong to a book. ` +
      (term.startsWith('-') ? 'BookStack does not exclude types: it searches the types a -{type:...} term names. ' : '') +
      `Remove the term, or name page or chapter in it.`
    );
  }
  // Keep the other names, each after the first with the `|` before it.
  const dropped: number[] = [];
  let first = true;
  let from = 0;
  for (const name of named) {
    const keep = !OUTSIDE_BOOK_TYPES.has(name);
    if (from > 0 && (!keep || first)) dropped.push(from - 1);
    if (keep) first = false;
    else for (let i = from; i < from + name.length; i++) dropped.push(i);
    from += name.length + 1;
  }
  return dropped;
}

function searchCount(count?: number): number {
  if (!count || !Number.isFinite(count)) return SEARCH_DEFAULT_COUNT;
  return Math.min(SEARCH_MAX_COUNT, Math.max(1, Math.floor(count)));
}

function searchOffset(offset?: number): number {
  return offset && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
}

/**
 * The results not already in `seen`, which is updated. Consecutive search page requests
 * can overlap when rankings shift between them.
 */
function unseenSearchResults(results: SearchResult[], seen = new Set<string>()): SearchResult[] {
  return results.filter((result) => {
    const key = `${result.type}:${result.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isLastSearchPage(results: SearchResult[], page: number, pageSize: number, total?: number): boolean {
  return results.length < pageSize || (total !== undefined && page * pageSize >= total);
}

/**
 * Whether results follow the window [offset, offset + count) that returned `window`.
 * BookStack's total counts every match, but before v25.11 it adds up the matches of each
 * type while paging each type on its own, so it can count more than follow the window. So
 * total only rules results out: results follow a full window or, when BookStack paged the
 * window per type, one in which some type filled its share. When a type's last results fill
 * its share exactly, this says results follow and the next window holds none.
 */
function searchHasMore(window: SearchResult[], perType: boolean, offset: number, count: number, total?: number): boolean {
  if (total !== undefined && offset + count >= total) return false;
  if (!perType) return window.length >= count;
  const perTypeCounts = new Map<string, number>();
  for (const result of window) perTypeCounts.set(result.type, (perTypeCounts.get(result.type) ?? 0) + 1);
  return [...perTypeCounts.values()].some((n) => n >= count);
}

// Writes to one page through this process run one at a time: replace_in_page,
// update_page, update_tags, restore_revision and delete_page share this lock, so a
// replacement cannot read a page, let another write from this server land, and
// then save over it.
// Books, chapters and shelves have a lock each too, under a key that names the
// type: update_book, update_chapter, update_shelf and update_tags share it, so a
// tag merge cannot read the tags, let a full-list save from this server land, and
// then save over it. Other BookStack clients are not covered; see
// BookStackClient.replaceInPage.
const SAVE_429_ATTEMPTS = 3;

/** A read-modify-write save got HTTP 429, so BookStack did not apply it. */
class SaveRateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super('BookStack rate limited the save');
  }
}
// Keys name the BookStack base URL and the item, not the account, so sessions
// using different BookStack accounts still wait for each other on one item. That
// is intended: it stops lost updates on the item whichever account saves.
const editLocks = new Map<string, Promise<unknown>>();

async function withEditLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = editLocks.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(() => undefined, () => undefined);
  editLocks.set(key, settled);
  try {
    return await run;
  } finally {
    if (editLocks.get(key) === settled) editLocks.delete(key);
  }
}

/**
 * Runs a read, recompute and save until the save is not rate limited. The save is
 * never resent as-is: a 429 means BookStack did not apply it, so after the server's
 * Retry-After delay the item is read again and the change recomputed, keeping any
 * edit another client made during the wait. At most SAVE_429_ATTEMPTS attempts.
 */
async function retryReadModifyWrite<T>(tool: string, item: string, once: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await once();
    } catch (error) {
      if (!(error instanceof SaveRateLimited)) throw error;
      if (attempt >= SAVE_429_ATTEMPTS) {
        throw new PublicError(
          `BookStack rate limited the save (HTTP 429) ${attempt} times. Nothing was saved; try again later.`
        );
      }
      console.error(`${tool}: save rate limited (429); re-reading the ${item} in ${error.retryAfterMs}ms (attempt ${attempt + 1}/${SAVE_429_ATTEMPTS})`);
      await sleep(error.retryAfterMs);
    }
  }
}

/** Items that carry tags, and their API path segment. */
const TAGGABLE_PATHS = { page: 'pages', book: 'books', chapter: 'chapters', shelf: 'shelves' } as const;
export type TaggableType = keyof typeof TAGGABLE_PATHS;
const MAX_TAG_CHANGES = 100;

/**
 * The longest tag name or value BookStack keeps whole. Its tags table uses string
 * columns, which its migrations create as VARCHAR(191) (Schema::defaultStringLength),
 * and its MySQL connection is not in strict mode, so a longer string is cut short
 * without an error. An addition that long would be saved shortened and then never
 * match the stored tag, so every repeat of the call would add it again. MySQL counts
 * utf8mb4 characters, so lengths here count code points, not UTF-16 units.
 */
export const MAX_TAG_LENGTH = 191;

/**
 * What BookStack trims from both ends of a tag name or value before it stores it.
 * Every request string first goes through Laravel's TrimStrings middleware, whose
 * Str::trim removes white space as PCRE's \s reads it with /u (\p{Z}, \h and \v),
 * NUL, and Laravel's list of invisible characters such as U+200B and U+FEFF. TagRepo
 * then applies PHP's trim(), whose characters are all in this set. JavaScript's
 * trim() removes fewer: it keeps U+200B, NUL and U+0085, for example. The trailing
 * pattern starts only at the first character of a run, as Laravel's does, so the
 * time taken stays in step with the length.
 */
const BOOKSTACK_TRIMMED = '[\\p{Z}\\t\\n\\v\\f\\r\\0\\u0085\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5' +
  '\\u180E\\u200B-\\u200F\\u2060-\\u2065\\u206A-\\u206F\\u2800\\u3164\\uFEFF\\uFFA0\\u{1D159}' +
  '\\u{1D173}-\\u{1D17A}\\u{E0020}]';
const BOOKSTACK_TRIM = new RegExp(
  `^${BOOKSTACK_TRIMMED}+|${BOOKSTACK_TRIMMED}(?<!${BOOKSTACK_TRIMMED}{2})${BOOKSTACK_TRIMMED}*$`, 'gu');

/** A tag name or value as BookStack will store it, apart from the length limit. */
export function trimAsBookStack(text: string): string {
  return text.replace(BOOKSTACK_TRIM, '');
}

/**
 * Refuses a tag name or value that is longer than MAX_TAG_LENGTH after trimming,
 * as BookStack trims before it stores. field names it in the error, such as
 * add[0].value or tags[2].name.
 */
function checkTagLength(text: string, field: string): void {
  if ([...trimAsBookStack(text)].length > MAX_TAG_LENGTH) {
    throw new PublicError(
      `${field} is longer than ${MAX_TAG_LENGTH} characters, the most BookStack stores; it would be saved cut short.`
    );
  }
}

/**
 * Refuses a tag name that BookStack would drop. Its TagRepo keeps a tag only if PHP's
 * boolval() of the trimmed name is true, which is false for '' and for '0', and
 * saves the rest of the list without an error.
 */
function checkTagName(name: string, field: string): void {
  const stored = trimAsBookStack(name);
  if (stored === '' || stored === '0') {
    throw new PublicError(
      `${field} must not be ${stored === '' ? 'blank' : '"0" once trimmed'}; BookStack would drop the tag without an error.`
    );
  }
}

/**
 * Checks the full tag list of a create or update before it is sent, so no tag is
 * dropped or saved cut short. Absent lists and non-string fields are left to the schema.
 */
function checkTagListLengths(tags: Tag[] | undefined): void {
  if (!Array.isArray(tags)) return;
  tags.forEach((tag, i) => {
    if (typeof tag?.name === 'string') checkTagName(tag.name, `tags[${i}].name`);
    for (const field of ['name', 'value'] as const) {
      const text = tag?.[field];
      if (typeof text === 'string') checkTagLength(text, `tags[${i}].${field}`);
    }
  });
}

export interface TagChanges {
  /** Tags to append unless the same name and value is already present. A missing value is a name-only tag. */
  add?: Array<{ name: string; value?: string }>;
  /** Tags to remove: every tag with the name, or only the one with the name and value. */
  remove?: Array<{ name: string; value?: string }>;
}

interface NormalizedTagChanges {
  add: Tag[];
  remove: Array<{ name: string; value?: string }>;
}

/**
 * Trims names and values as BookStack does when it saves them, so a comparison
 * with stored tags sees what BookStack would store. Refuses an empty
 * request and blank names, which BookStack would silently drop, additions named
 * '0', which it drops too, and additions longer than MAX_TAG_LENGTH, which it would
 * silently cut short. Removals are not checked for '0' or length: they are only
 * compared with stored tags, never saved.
 */
function normalizeTagChanges(changes: TagChanges): NormalizedTagChanges {
  const add = changes.add ?? [];
  const remove = changes.remove ?? [];
  if (!Array.isArray(add) || !Array.isArray(remove)) {
    throw new PublicError('add and remove must be lists of tags.');
  }
  if (add.length === 0 && remove.length === 0) {
    throw new PublicError('Pass at least one tag in add or remove.');
  }
  if (add.length > MAX_TAG_CHANGES || remove.length > MAX_TAG_CHANGES) {
    throw new PublicError(`add and remove take at most ${MAX_TAG_CHANGES} tags each.`);
  }
  const clean = (tag: { name: string; value?: string }, list: string, i: number) => {
    if (typeof tag?.name !== 'string' || trimAsBookStack(tag.name) === '') {
      throw new PublicError(`${list}[${i}].name must not be blank.`);
    }
    if (tag.value !== undefined && typeof tag.value !== 'string') {
      throw new PublicError(`${list}[${i}].value must be a string.`);
    }
    return { name: trimAsBookStack(tag.name), value: tag.value === undefined ? undefined : trimAsBookStack(tag.value) };
  };
  return {
    add: add.map((tag, i) => {
      const { name, value = '' } = clean(tag, 'add', i);
      checkTagName(name, `add[${i}].name`);
      checkTagLength(name, `add[${i}].name`);
      checkTagLength(value, `add[${i}].value`);
      return { name, value };
    }),
    remove: remove.map((tag, i) => {
      const { name, value } = clean(tag, 'remove', i);
      return value === undefined ? { name } : { name, value };
    }),
  };
}

/** A BookStack tag list reduced to name/value pairs; null if the item has none to read. */
function plainTags(tags: unknown): Tag[] | null {
  if (!Array.isArray(tags)) return null;
  return tags.map(tag => ({
    name: typeof tag?.name === 'string' ? tag.name : String(tag?.name ?? ''),
    value: typeof tag?.value === 'string' ? tag.value : String(tag?.value ?? ''),
  }));
}

function sameTags(a: Tag[], b: Tag[]): boolean {
  return a.length === b.length && a.every((tag, i) => tag.name === b[i].name && tag.value === b[i].value);
}

/** The same name/value pairs, in any order. */
function sameTagSet(a: Tag[], b: Tag[]): boolean {
  const keys = (tags: Tag[]) => tags.map(tag => JSON.stringify([tag.name, tag.value])).sort();
  const [left, right] = [keys(a), keys(b)];
  return left.length === right.length && left.every((key, i) => key === right[i]);
}

/**
 * Applies removals to the current list, then appends each addition whose name and
 * value are not already present. Existing tags keep their order, and tags not named
 * in remove are kept as they are. Names and values match exactly (case-sensitive).
 * Removals that matched no tag are returned as notFound.
 */
export function mergeTags(current: Tag[], changes: TagChanges): { tags: Tag[]; notFound: Array<{ name: string; value?: string }> } {
  const { add, remove } = normalizeTagChanges(changes);
  const matches = (tag: Tag, removal: { name: string; value?: string }) =>
    tag.name === removal.name && (removal.value === undefined || tag.value === removal.value);
  const notFound = remove.filter(removal => !current.some(tag => matches(tag, removal)));
  const tags = current.filter(tag => !remove.some(removal => matches(tag, removal)));
  for (const tag of add) {
    if (!tags.some(existing => existing.name === tag.name && existing.value === tag.value)) tags.push(tag);
  }
  return { tags, notFound };
}

/**
 * A name as a reader sees it: BookStack trims names on save, case is ignored, and
 * names are put in Unicode NFC. BookStack stores names as sent, so "é" typed as one
 * code point and as "e" plus a combining accent look the same but differ as text.
 */
function entityNameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

function sameEntityName(a: unknown, b: string): boolean {
  return typeof a === 'string' && entityNameKey(a) === entityNameKey(b);
}

// 500 is BookStack's default API_MAX_ITEM_COUNT. 20 pages covers 10,000 chapters
// in one book at that size; past that the duplicate check stops rather than loop on.
const CHAPTER_LIST_PAGE_SIZE = 500;
const CHAPTER_LIST_MAX_PAGES = 20;

/** Whether a page's stored source is Markdown rather than HTML. */
function hasMarkdownSource(page: any): boolean {
  // The stored markdown decides the source, not the editor column. BookStack keeps
  // markdown only when a save had non-empty markdown, and clears it on every HTML
  // save, so non-empty markdown means the source is Markdown and empty markdown
  // means it is HTML. The editor column only changes for accounts with the "change
  // editor" permission, so an API save by any other account leaves it behind:
  // "wysiwyg" on a page now holding Markdown (saving html would discard that
  // source), or "markdown" on a page now holding HTML (its markdown is empty, so
  // only raw_html can match).
  if (typeof page?.markdown === 'string' && page.markdown !== '') return true;
  // An empty Markdown page: nothing is stored in either format, so it stays Markdown
  // and no edit may save it as HTML.
  return page?.editor === 'markdown' && !hasNonBlankText(page?.raw_html) && !hasNonBlankText(page?.html);
}

/** The stored source an edit must be applied to, and the update field it saves through. */
function readEditableSource(page: any): { field: 'markdown' | 'html'; content: string } {
  if (hasMarkdownSource(page)) {
    return { field: 'markdown', content: typeof page.markdown === 'string' ? page.markdown : '' };
  }
  if (typeof page?.raw_html !== 'string') {
    // Rendered html has includes resolved and content filtering applied; saving it
    // back would bake those into the page.
    throw new PublicError('BookStack did not return the stored page HTML (raw_html), so the page cannot be edited safely in place. Use update_page instead.');
  }
  return { field: 'html', content: page.raw_html };
}

/** Whether a priority BookStack returned is the one requested. Some PHP/database
 * setups return integer columns as numeric strings. */
function priorityMatches(value: unknown, requested: number): boolean {
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  return numeric && Number(value) === requested;
}

const DEFAULT_CONTENT_LIMIT = 50000;

/**
 * Why get_page could not use BookStack's Markdown export, for the note on the HTML it returns
 * instead. 'refused' is HTTP 403, which BookStack returns when the API account lacks the
 * Export Content permission (the page read just before it succeeded, so the token and page
 * access are fine). 'failed' is any other error, such as a timeout, a rate limit or a 5xx,
 * which a later read may not hit.
 */
type MarkdownExportProblem = 'refused' | 'failed' | 'empty';

/**
 * Ends every note on a rendered-HTML substitute. Rendering expands {{@id#section}} includes
 * and filters content, so that HTML edited and saved back would turn includes into static
 * copies and drop what was filtered; the stored source is format raw.
 */
const RENDERED_SUBSTITUTE_EDIT_NOTE = ' It is the rendered reader view, not the stored source: to edit the page, read format raw and send that back as update_page.html.';

/**
 * The note returned with a page whose requested Markdown or plain text came back empty
 * while the page has HTML, so its HTML is returned instead.
 */
function contentFallbackNote(format: 'markdown' | 'text', exportProblem?: MarkdownExportProblem): string {
  if (format === 'text') {
    return `This page has no plain text (it may hold only images or embeds), so its rendered HTML is returned instead.${RENDERED_SUBSTITUTE_EDIT_NOTE}`;
  }
  const exportPart =
    exportProblem === 'refused' ? " and BookStack refused its Markdown export, which needs the Export Content permission on the API account"
      : exportProblem === 'failed' ? " and BookStack's Markdown export failed (for example a timeout or server error; a later read may return Markdown)"
      : exportProblem === 'empty' ? " and BookStack's Markdown export returned nothing"
      : '';
  return `This page has no Markdown source (its content is stored as HTML)${exportPart}, so its rendered HTML is returned instead.${RENDERED_SUBSTITUTE_EDIT_NOTE}`;
}

/**
 * Added to that note on a chunk after the first. Every get_page call decides the format
 * again, so a Markdown export that works on one call and fails on the next switches a paged
 * read from Markdown to HTML part way, and offsets into one format mean nothing in the other.
 */
const PAGED_FALLBACK_NOTE = ' If earlier chunks of this read had another content_format or content_total_chars, restart at offset 0.';

/**
 * The note on a Markdown read of a Markdown-editor page that holds no stored Markdown, only
 * HTML. An account without the "change editor" permission that saves such a page as HTML
 * leaves its editor at "markdown" and clears its Markdown, so the Markdown returned is
 * BookStack's export of the HTML. Without a note a caller takes it for the page's source,
 * and saving it back with update_page markdown converts the page.
 */
const MARKDOWN_EDITOR_EXPORT_NOTE = 'This page uses the Markdown editor but has no stored Markdown (it was last saved as HTML), so this Markdown is BookStack\'s export of its HTML. Saving Markdown with update_page would replace the stored HTML; to keep it, edit format raw and save that back as html.';

// BookStack base URLs whose export refusal has already been logged. An account without
// Export Content is refused on every Markdown or plain-text read of a page with no stored
// Markdown, so logging each one filled stderr with the same line. Each caller still gets
// the reason in content_note.
const loggedExportRefusals = new Set<string>();

function logExportRefusalOnce(baseUrl: string): void {
  if (loggedExportRefusals.has(baseUrl)) return;
  loggedExportRefusals.add(baseUrl);
  console.error('BookStack refused a page export (HTTP 403), which needs the Export Content permission on the API account. Pages without stored Markdown are read as HTML, or as text stripped from it. Logged once per process.');
}

function hasNonBlankText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Largest file, decoded, that get_attachment returns with include_content: true.
 * Base64 makes it a third larger again in the response. */
export const MAX_ATTACHMENT_CONTENT_BYTES = 1024 * 1024;

/**
 * The most of BookStack's attachment read that get_attachment downloads. BookStack streams a
 * file attachment's whole file, base64-encoded, inside that JSON response, whether or not the
 * file is wanted, so without a cap every call on a large file would buffer all of it (about
 * 67 MB for a 50 MB file) before discarding it. This fits a file of
 * MAX_ATTACHMENT_CONTENT_BYTES plus 64 KiB for the rest of the record, which is far more
 * than names, links and user details take; a longer response is cut off there.
 */
const ATTACHMENT_READ_MAX_BYTES = Math.ceil(MAX_ATTACHMENT_CONTENT_BYTES / 3) * 4 + 64 * 1024;

/**
 * Whether a request made with maxContentLength failed because the response went over it.
 * Axios reports that as ERR_BAD_RESPONSE without an HTTP status; a response that breaks off
 * or cannot be decoded carries the status it started with.
 */
function exceededMaxContentLength(error: unknown): boolean {
  const { status, code } = safeErrorDetails(error);
  return code === 'ERR_BAD_RESPONSE' && status === undefined;
}

/** Rounded up, so a file just over a limit never reads as equal to it. */
function formatMiB(bytes: number): string {
  return `${Math.ceil(bytes / (1024 * 1024) * 100) / 100} MiB`;
}

/** Character-range slicing so very large page content can be paginated. */
function sliceContent(content: string, options?: { offset?: number; limit?: number }) {
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = Math.max(1, options?.limit ?? DEFAULT_CONTENT_LIMIT);
  const slice = content.substring(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const truncated = nextOffset < content.length;
  return {
    content_total_chars: content.length,
    content_offset: offset,
    content_returned_chars: slice.length,
    content_truncated: truncated,
    content_next_offset: truncated ? nextOffset : null,
    content: slice
  };
}

const MAX_EDITS = 50;

const DAY_MS = 24 * 60 * 60 * 1000;
/** get_recent_changes bounds, shared by the tool schema and the client. */
export const RECENT_CHANGES_MAX_LIMIT = 100;
export const RECENT_CHANGES_MAX_DAYS = 3650;
// The listing endpoint get_recent_changes reads for each content type. `all`
// covers the same four types an unfiltered BookStack search does; shelves keep
// search's `bookshelf` type name so URLs and callers see the same value.
const RECENT_CHANGES_SOURCES = {
  page: '/pages',
  chapter: '/chapters',
  book: '/books',
  bookshelf: '/shelves',
} as const;
type RecentChangesType = keyof typeof RECENT_CHANGES_SOURCES;

export interface PageEdit {
  old_text: string;
  new_text: string;
}

/** One edit as old_text/new_text, or a list as edits; never both. */
function normalizeEdits(data: { old_text?: string; new_text?: string; edits?: PageEdit[] }): PageEdit[] {
  if (data.edits !== undefined) {
    if (data.old_text !== undefined || data.new_text !== undefined) {
      throw new PublicError('Pass either old_text and new_text, or edits, not both.');
    }
    if (!Array.isArray(data.edits) || data.edits.length === 0 || data.edits.length > MAX_EDITS) {
      throw new PublicError(`edits must list 1 to ${MAX_EDITS} edits.`);
    }
    data.edits.forEach((edit, i) => validateEdit(edit, `edits[${i}].`));
    return data.edits;
  }
  const edit = { old_text: data.old_text as string, new_text: data.new_text as string };
  validateEdit(edit, '');
  return [edit];
}

function validateEdit(edit: PageEdit, prefix: string): void {
  if (typeof edit?.old_text !== 'string' || edit.old_text.length === 0) {
    throw new PublicError(`${prefix}old_text must not be empty.`);
  }
  if (typeof edit.new_text !== 'string') {
    throw new PublicError(`${prefix}new_text must be a string (use an empty string to delete old_text).`);
  }
}

/** Positions of every edit in the original source; refuses missing, repeated or overlapping matches. */
function locateEdits(source: string, edits: PageEdit[]): Array<PageEdit & { index: number; n: number }> {
  const located = edits.map((edit, i) => {
    try {
      return { ...edit, index: findSingleOccurrence(source, edit.old_text), n: i + 1 };
    } catch (error) {
      if (edits.length > 1 && error instanceof PublicError) {
        throw new PublicError(`Edit ${i + 1} of ${edits.length}: ${error.message}`);
      }
      throw error;
    }
  });
  const ordered = [...located].sort((a, b) => a.index - b.index);
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1];
    if (before.index + before.old_text.length > ordered[i].index) {
      const [first, second] = [before.n, ordered[i].n].sort((a, b) => a - b);
      throw new PublicError(`Edits ${first} and ${second} overlap in the page source. Nothing was saved; combine them into one edit.`);
    }
  }
  return located;
}

/** Index of the only occurrence of needle, counting overlapping matches. */
function findSingleOccurrence(haystack: string, needle: string): number {
  const first = haystack.indexOf(needle);
  if (first === -1) {
    let hint = '';
    if (haystack.includes('\r\n') && needle.includes('\n') && !needle.includes('\r\n')) {
      hint = ' The stored source uses CRLF line endings; old_text must match them exactly.';
    }
    throw new PublicError(`old_text was not found in the page source. Nothing was saved. Matching is exact and case-sensitive against the stored source (get_page format "markdown" for pages with stored Markdown, "raw" for pages stored as HTML, whatever their editor).${hint}`);
  }
  let count = 1;
  for (let at = haystack.indexOf(needle, first + 1); at !== -1; at = haystack.indexOf(needle, at + 1)) count++;
  if (count > 1) {
    throw new PublicError(`old_text matches ${count} times in the page source. Nothing was saved. Include more surrounding text so it matches exactly once.`);
  }
  return first;
}

export interface BookStackConfig {
  baseUrl: string;
  tokenId: string;
  tokenSecret: string;
  enableWrite?: boolean;
  insecureSkipTlsVerify?: boolean;
  /** Per-request HTTP timeout in ms. Bounds a slow/hung BookStack response so a
   *  call fails cleanly instead of hanging until the MCP client gives up. */
  timeoutMs?: number;
  /** Total budget per API request, including queueing and 429 retries. Default 60s. */
  retryTimeoutMs?: number;
  /** Isolate permission-dependent slug lookups for request-supplied identities. */
  privateSlugCache?: boolean;
  allowLocalImageFiles?: boolean;
  imageAllowedHosts?: string[];
  /** Max concurrent in-flight HTTP requests to BookStack, process-wide per base
   *  URL. Bounds concurrent requests to smooth out parallel bursts (the pattern
   *  that triggers 429 storms). This complements, does not replace, the 429
   *  backoff/retry; it does not itself cap the request rate. Default 4. */
  maxConcurrency?: number;
}

const DEFAULT_TIMEOUT_MS = 30000;

export interface Book {
  id: number;
  name: string;
  slug: string;
  description: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
}

export interface Page {
  id: number;
  book_id: number;
  chapter_id?: number;
  name: string;
  slug: string;
  html: string;
  /** Stored editor HTML, before BookStack's render step (includes, content filtering). */
  raw_html?: string;
  markdown: string;
  text: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
}

export type PageContentFormat = 'markdown' | 'html' | 'text' | 'raw';
export type RevisionContentFormat = 'raw' | 'html' | 'markdown';

export interface Chapter {
  id: number;
  book_id: number;
  name: string;
  slug: string;
  description: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
}

export interface Shelf {
  id: number;
  name: string;
  slug: string;
  description: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
  books: Book[];
  tags: Tag[];
}

export interface Tag {
  name: string;
  value: string;
}

export interface Attachment {
  id: number;
  name: string;
  extension: string;
  uploaded_to: number;
  external: boolean;
  order: number;
  created_at: string;
  updated_at: string;
  created_by: number;
  updated_by: number;
  links?: {
    html: string;
    markdown: string;
  };
}

export interface User {
  id: number;
  name: string;
  slug: string;
  email?: string;
  external_auth_id?: string;
  created_at?: string;
  updated_at?: string;
  last_activity_at?: string;
  profile_url?: string;
  edit_url?: string;
  avatar_url?: string;
}

/**
 * One result of BookStack's /api/search, which first appeared in v21.11. Other fields it
 * sends, such as draft and template, pass through unread.
 */
export interface SearchResult {
  type: string;
  id: number;
  name: string;
  slug: string;
  book_id?: number;
  chapter_id?: number;
  created_at?: string;
  updated_at?: string;
  tags?: { name: string; value: string }[];
  /** BookStack's link to the item, built from its APP_URL. Returned from v21.12. */
  url?: string;
  /** Parent book (pages and chapters) and chapter (pages in one). Returned from v24.12. */
  book?: { id: number; name: string; slug: string };
  chapter?: { id: number; name: string; slug: string };
  /**
   * The name, and about 260 characters of the item's text around the matched terms (its
   * start when the query has no terms), each escaped as HTML with <strong> around every
   * match. Returned from v21.12.
   */
  preview_html?: { name?: string; content?: string };
}

/**
 * One window of a search's results, from whichever BookStack search was read. `total` is the
 * number of matches when it is known, and `more` whether results follow the window.
 */
interface SearchWindow {
  results: SearchResult[];
  total?: number;
  more: boolean;
}

export interface ListResponse<T> {
  data: T[];
  total: number;
}

// How long a completed bulk warm stays fresh before the next lookup re-sweeps
// `/books` (books get created/renamed). Gaps within the window are handled by
// the lazy per-id fetch in getBookSlug.
const SLUG_CACHE_TTL_MS = 10 * 60 * 1000;

interface SlugCacheEntry {
  cache: Map<number, string>;
  // In-flight single-book lookups, keyed by id, so concurrent callers for the
  // same book share one request instead of stampeding BookStack.
  inflight: Map<number, Promise<string>>;
  // The in-progress bulk warm (present only while one is running), so concurrent
  // callers await one warm instead of each sweeping /books.
  warm?: Promise<void>;
  // When the last warm completed (ms); undefined until the first warm finishes.
  warmedAt?: number;
}

// Process-wide slug caches keyed by BookStack base URL. The book-id -> slug
// mapping is identical for every caller of the same BookStack instance
// regardless of which API token is used, so sharing it across the per-session
// BookStackClient instances (index.ts builds one per MCP session) turns a
// per-session bulk warm into one warm per process per TTL — far fewer /books
// calls against the single, rate-limited (180/min) shared service token.
const slugCaches: Map<string, SlugCacheEntry> = new Map();

function getSlugCacheEntry(baseUrl: string): SlugCacheEntry {
  let entry = slugCaches.get(baseUrl);
  if (!entry) {
    entry = { cache: new Map(), inflight: new Map() };
    slugCaches.set(baseUrl, entry);
  }
  return entry;
}

const DEFAULT_MAX_CONCURRENCY = 4;

// Process-wide concurrency limiters, one per BookStack base URL — shared across
// all sessions/clients so they cannot collectively exceed the per-token rate
// limit. Mirrors the slugCaches sharing model.
const concurrencyLimiters: Map<string, Semaphore> = new Map();

function getConcurrencyLimiter(baseUrl: string, max: number): Semaphore {
  let limiter = concurrencyLimiters.get(baseUrl);
  if (!limiter) {
    limiter = new Semaphore(max);
    concurrencyLimiters.set(baseUrl, limiter);
  }
  return limiter;
}

export class BookStackClient {
  private client: AxiosInstance;
  private enableWrite: boolean;
  private baseUrl: string;
  private slugCache: SlugCacheEntry;
  private imageSourcePolicy: Pick<BookStackConfig, 'allowLocalImageFiles' | 'imageAllowedHosts'>;

  constructor(config: BookStackConfig) {
    this.enableWrite = config.enableWrite || false;
    this.baseUrl = config.baseUrl;
    this.imageSourcePolicy = config;
    this.slugCache = config.privateSlugCache
      ? { cache: new Map(), inflight: new Map() }
      : getSlugCacheEntry(config.baseUrl);
    const limiter = getConcurrencyLimiter(
      config.baseUrl,
      config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY
    );
    const baseAdapter: AxiosAdapter = axios.getAdapter(axios.defaults.adapter);

    this.client = axios.create({
      baseURL: `${config.baseUrl}/api`,
      timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      headers: {
        'Authorization': `Token ${config.tokenId}:${config.tokenSecret}`,
        'Content-Type': 'application/json'
      },
      httpsAgent: config.insecureSkipTlsVerify
        ? new https.Agent({ rejectUnauthorized: false })
        : undefined,
      adapter: rateLimitedAdapter(baseAdapter, limiter, config.retryTimeoutMs ?? 60000),
    });
    // Do not let SDK error conversion or callers expose Axios config/bodies.
    this.client.interceptors.response.use(undefined, error => {
      throw safeError(error, 'BookStack request failed');
    });
  }

  private applyFilters(params: Record<string, any>, filter?: Record<string, any>): void {
    if (!filter) return;
    for (const [key, value] of Object.entries(filter)) {
      if (value === undefined || value === null) continue;
      params[`filter[${key}]`] = value;
    }
  }

  /**
   * Populate the process-wide book-slug cache from a single bulk `/books`
   * listing. Enhancing a result set resolves a slug per item; without a warm
   * cache a search whose results span (or even share) many books fires a
   * concurrent `GET /books/{id}` per item — a cache stampede that BookStack
   * rate-limits (429), and the retrying requests pile up in memory until the
   * process OOMs. The warm is shared across all client instances for this base
   * URL (see slugCaches) and re-runs at most once per SLUG_CACHE_TTL_MS, so
   * many MCP sessions cost one sweep, not one each. Concurrent callers await the
   * single in-flight warm. Failure is non-fatal: getBookSlug lazily fills gaps.
   */
  private async warmBookSlugCache(): Promise<void> {
    const entry = this.slugCache;

    // A completed warm is still fresh → nothing to do (lazy fetch covers gaps).
    if (entry.warmedAt !== undefined && Date.now() - entry.warmedAt < SLUG_CACHE_TTL_MS) {
      return;
    }
    // A warm is already running → join it instead of starting another sweep.
    if (entry.warm) return entry.warm;

    entry.warm = (async () => {
      // BookStack lowers count to its API_MAX_ITEM_COUNT setting (500 by default),
      // so a page can hold fewer books than asked for and still not be the last.
      // Page on by the books received until BookStack's total is reached.
      const pageSize = 500;
      const maxPages = 20; // safety cap (10k books at 500 a page) — huge wikis fall back to lazy fills
      try {
        let offset = 0;
        for (let page = 0; page < maxPages; page++) {
          const response = await this.client.get('/books', {
            params: { count: pageSize, offset }
          });
          const books: Book[] = response.data?.data ?? [];
          for (const book of books) {
            if (book?.id != null) entry.cache.set(book.id, book.slug || String(book.id));
          }
          offset += books.length;
          const total = response.data?.total;
          // Without a total to go by, a short page is taken as the last.
          if (books.length === 0 || (typeof total === 'number' ? offset >= total : books.length < pageSize)) break;
        }
      } catch {
        // Non-fatal: leave the cache partially warm; getBookSlug lazily fills gaps.
      } finally {
        // Stamp on completion (success or caught failure) so a broken BookStack
        // can't trigger a warm-storm; clear the in-flight promise so the next
        // lookup after the TTL can re-sweep.
        entry.warmedAt = Date.now();
        entry.warm = undefined;
      }
    })();
    return entry.warm;
  }

  private async getBookSlug(bookId: number): Promise<string> {
    // A single bulk warm turns the per-result N+1 into +1; after it, every book
    // that existed at warm time is a cache hit — shared across all sessions.
    await this.warmBookSlugCache();

    const entry = this.slugCache;
    const cached = entry.cache.get(bookId);
    if (cached !== undefined) return cached;

    // Gap (book created after warm, or beyond the warm cap): lazily fetch it, but
    // share one in-flight request across concurrent callers so a batch of results
    // referencing the same new book can't stampede.
    const inflight = entry.inflight.get(bookId);
    if (inflight) return inflight;

    const request = (async () => {
      try {
        const response = await this.client.get(`/books/${bookId}`);
        const slug = response.data.slug || String(bookId);
        entry.cache.set(bookId, slug);
        return slug;
      } catch (error) {
        // Fallback to ID if book fetch fails
        return String(bookId);
      } finally {
        entry.inflight.delete(bookId);
      }
    })();
    entry.inflight.set(bookId, request);
    return request;
  }

  // URL generation utilities
  private generateBookUrl(book: Book): string {
    return `${this.baseUrl}/books/${book.slug || book.id}`;
  }

  private async generatePageUrl(page: Page): Promise<string> {
    const bookSlug = await this.getBookSlug(page.book_id);
    return `${this.baseUrl}/books/${bookSlug}/page/${page.slug || page.id}`;
  }

  private async generateChapterUrl(chapter: Chapter): Promise<string> {
    const bookSlug = await this.getBookSlug(chapter.book_id);
    return `${this.baseUrl}/books/${bookSlug}/chapter/${chapter.slug || chapter.id}`;
  }

  private generateShelfUrl(shelf: Shelf): string {
    return `${this.baseUrl}/shelves/${shelf.slug || shelf.id}`;
  }

  private generateSearchUrl(query: string): string {
    const encodedQuery = encodeURIComponent(query);
    return `${this.baseUrl}/search?term=${encodedQuery}`;
  }

  // Enhanced response helpers. Each one adds only `url` on top of the raw
  // BookStack record — narrated/duplicate fields (direct_link, *_friendly,
  // content_info, summary, location, etc.) were removed to shrink the MCP
  // payload; the LLM can derive them from the raw fields when needed.
  private enhanceBookResponse(book: Book): any {
    return {
      ...book,
      url: this.generateBookUrl(book)
    };
  }

  private async enhancePageResponse(page: Page, options?: {
    format?: PageContentFormat;
    offset?: number;
    limit?: number;
    /** false returns the metadata and content_total_chars without the body. */
    includeContent?: boolean;
    /** Set by getPage when it tried BookStack's Markdown export and could not use it. */
    markdownExportProblem?: MarkdownExportProblem;
    /** Returned as content_note unless the HTML substitute below replaces the content. */
    contentNote?: string;
  }): Promise<any> {
    const url = await this.generatePageUrl(page);

    // Pick a single content format to return to avoid 3x duplication (html + markdown + text).
    // 'raw' is the stored editor HTML; unlike 'html' it has not been through BookStack's
    // render step, so it is the safe base for HTML written back with update_page.
    // Markdown-authored pages should be edited through 'markdown' instead.
    let format: PageContentFormat = options?.format ?? 'markdown';
    let fullContent: string =
      (format === 'html' ? page.html
        : format === 'raw' ? page.raw_html
        : format === 'text' ? page.text
        : page.markdown) || '';

    // Markdown and plain text are derived from the page's HTML, and can be missing when the
    // page has content: an HTML page has no Markdown source and the export fallback needs a
    // permission many API accounts lack. Returning nothing there reads as an empty page, so
    // return the rendered HTML instead, labelled as such, with a note saying why.
    let contentNote = options?.contentNote;
    if ((format === 'markdown' || format === 'text') && fullContent.trim() === '' && hasNonBlankText(page.html)) {
      contentNote = contentFallbackNote(format, options?.markdownExportProblem);
      if (options?.includeContent !== false && (options?.offset ?? 0) > 0) contentNote += PAGED_FALLBACK_NOTE;
      format = 'html';
      fullContent = page.html;
    }

    // Strip duplicate large fields from the base page object. raw_html is the
    // unprocessed editor source BookStack returns alongside html/markdown/text;
    // leaving it in would bypass the limit/offset pagination and can blow past
    // MCP token caps for large pages.
    const { html: _h, markdown: _m, text: _t, raw_html: _r, ...pageMeta } = page as any;

    return {
      ...pageMeta,
      url,
      word_count: countWords(page),
      content_format: format,
      ...(contentNote ? { content_note: contentNote } : {}),
      ...(options?.includeContent === false
        ? { content_total_chars: fullContent.length }
        : sliceContent(fullContent, options))
    };
  }

  /**
   * What create_page and update_page return by default: the saved page's stored source, the
   * same source update_page takes back. Always echoing Markdown returned an empty body for
   * every HTML (WYSIWYG) page, because BookStack keeps no Markdown for them, so callers could
   * not tell the save worked without reading the page again. HTML pages echo raw_html, the
   * stored editor HTML that BookStack's create and update responses carry, not the rendered
   * html: rendering expands {{@id#section}} includes and filters content, so a rendered echo
   * edited and saved back would turn includes into static copies and drop filtered content.
   */
  private async pageWriteEcho(page: any): Promise<any> {
    // The same rule replace_in_page edits by, so an echo is always the source it would edit.
    if (hasMarkdownSource(page)) {
      return await this.enhancePageResponse(page, { format: 'markdown' });
    }
    if (typeof page?.raw_html === 'string') {
      // A Markdown page saved as HTML by an account that cannot change editors keeps
      // editor "markdown" with no Markdown left; say why its echo is HTML.
      const contentNote = page?.editor === 'markdown'
        ? 'This page has no Markdown source (it was last saved as HTML), so its stored editor HTML is returned instead.'
        : undefined;
      return await this.enhancePageResponse(page, { format: 'raw', contentNote });
    }
    return await this.enhancePageResponse(page, {
      format: 'html',
      contentNote: 'BookStack did not return this page\'s stored editor HTML (raw_html), so its rendered HTML is returned instead. Rendered HTML is the reader view, not the stored source: do not use it as the base for the next update_page.'
    });
  }

  /**
   * What create_page and update_page return with include_content: false: enough to confirm the
   * save and find the page, without echoing its content. On large pages the echo
   * cost as much as reading the page again, on every write.
   */
  private async pageWriteReceipt(page: any): Promise<any> {
    return {
      id: page.id,
      name: page.name,
      slug: page.slug,
      book_id: page.book_id,
      chapter_id: page.chapter_id,
      priority: page.priority,
      draft: page.draft,
      editor: page.editor,
      revision_count: page.revision_count,
      updated_at: page.updated_at,
      tags: page.tags,
      word_count: countWords(page),
      url: await this.generatePageUrl(page),
    };
  }

  private async enhanceChapterResponse(chapter: Chapter): Promise<any> {
    const url = await this.generateChapterUrl(chapter);
    return { ...chapter, url };
  }

  private enhanceShelfResponse(shelf: Shelf): any {
    return {
      ...shelf,
      url: this.generateShelfUrl(shelf),
      books: shelf.books?.map(book => this.enhanceBookResponse(book))
    };
  }

  /**
   * A BookStack search result as every tool returns it, whichever search route it came
   * from. BookStack's preview_html becomes content_preview, a short plain-text form of its
   * content; its name half repeats `name`. BookStack's own url is kept, and one is built
   * only when it is missing (before v21.12), which saves looking up book slugs.
   */
  private async shapeSearchResult(result: SearchResult): Promise<any> {
    const { preview_html: previewHtml, ...fields } = result;
    const out: any = { ...fields };
    if (typeof out.url !== 'string' || !out.url) out.url = await this.generateContentUrl(result);
    const content = previewHtml?.content;
    if (typeof content === 'string') {
      const preview = htmlSnippetToText(content, SEARCH_PREVIEW_MAX_CHARS);
      if (preview) out.content_preview = preview;
    }
    return out;
  }

  private async generateContentUrl(result: SearchResult): Promise<string> {
    switch (result.type) {
      case 'page':
        if (result.book_id) {
          const bookSlug = await this.getBookSlug(result.book_id);
          return `${this.baseUrl}/books/${bookSlug}/page/${result.slug || result.id}`;
        }
        return `${this.baseUrl}/link/${result.id}`;
      case 'chapter':
        if (result.book_id) {
          const bookSlug = await this.getBookSlug(result.book_id);
          return `${this.baseUrl}/books/${bookSlug}/chapter/${result.slug || result.id}`;
        }
        return `${this.baseUrl}/link/${result.id}`;
      case 'book':
        return `${this.baseUrl}/books/${result.slug || result.id}`;
      case 'bookshelf':
      case 'shelf':
        return `${this.baseUrl}/shelves/${result.slug || result.id}`;
      default:
        return `${this.baseUrl}/link/${result.id}`;
    }
  }

  async searchContent(query: string, options?: {
    type?: 'book' | 'page' | 'chapter' | 'bookshelf';
    bookId?: number;
    count?: number;
    offset?: number;
  }): Promise<any> {
    checkSearchQueryLength(query);
    const scope = resolveBookScope(query, options?.bookId);
    let type: string | undefined = options?.type;
    if (scope.bookId !== undefined) {
      if (type === 'book' || type === 'bookshelf') {
        throw new PublicError(`type "${type}" cannot be combined with book_id: only pages and chapters belong to a book.`);
      }
      // Only pages and chapters carry a book_id, so keep books and shelves from
      // taking up the scan, unless the query already chooses its own types. A term
      // BookStack does not apply, such as {Type:page} or one in a phrase, does not.
      if (!type && !scope.typeTerm) type = 'page|chapter';
    }
    return this.runSearch(scope.query, type, scope.bookId, options);
  }

  async searchPages(query: string, options?: {
    bookId?: number;
    count?: number;
    offset?: number;
  }): Promise<any> {
    checkSearchQueryLength(query);
    const scope = resolveBookScope(query, options?.bookId);
    return this.runSearch(scope.query, 'page', scope.bookId, options);
  }

  /** The search behind search_content and search_pages. */
  private async runSearch(query: string, type: string | undefined, bookId: number | undefined, options?: {
    count?: number;
    offset?: number;
  }): Promise<any> {
    validateUserIdFilters(query);
    const searchQuery = (type ? `{type:${type}} ${query}` : query).trim();
    if (!searchQuery) {
      // BookStack answers an empty query with HTTP 422.
      throw new PublicError('The search query is empty. Give search terms or a filter such as {type:page}.');
    }
    const count = searchCount(options?.count);
    const offset = searchOffset(options?.offset);
    if (bookId === undefined) {
      return this.searchResponse(query, offset, count, await this.searchWindow(searchQuery, offset, count));
    }

    // BookStack's own book search (v26.09+) where it exists, else the scan below. Both
    // build the same response, with book_filter ahead of the results.
    const inBook = await this.searchInBook(searchQuery, bookId, offset, count);
    if (inBook) return this.searchResponse(query, offset, count, inBook, { book_id: bookId });

    const scan = await this.searchWithinBook(searchQuery, bookId, offset, count);
    const bookFilter: Record<string, unknown> = { book_id: bookId, scanned: scan.scanned };
    if (scan.truncated) {
      bookFilter.truncated = true;
      bookFilter.note = `This BookStack version (before v26.09) cannot search within a book, so only ${scan.scanned} ` +
        `of its highest-ranked matches across the wiki were checked here; matches in this book that rank ` +
        `lower may be missing. Add more specific search terms to find them.`;
    }
    return this.searchResponse(query, offset, count, scan, bookFilter);
  }

  /**
   * What search_content and search_pages return for one window of results, whichever
   * BookStack search it was read from: the number of matches when known, the number
   * returned, the offset to continue from, any book filter or note, and then the results,
   * each shaped by shapeSearchResult.
   */
  private async searchResponse(
    query: string,
    offset: number,
    count: number,
    window: SearchWindow,
    bookFilter?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {
      search_query: query,
      search_url: this.generateSearchUrl(query),
    };
    if (window.total !== undefined) out.total = window.total;
    out.returned = window.results.length;
    out.next_offset = window.more ? offset + count : null;
    if (bookFilter) out.book_filter = bookFilter;
    if (window.results.length > count) {
      // Only a BookStack that pages each content type separately returns more than count.
      // Advancing offset by the number returned would then skip results, so say how to go on.
      out.note = `This BookStack version pages search results by content type, so up to ${count} ` +
        `results of each type are returned.` +
        (window.more ? ` To continue, use offset ${offset + count}.` : '');
    }
    // Last, so the summary, note and book filter are read before the results.
    out.results = await Promise.all(window.results.map((result) => this.shapeSearchResult(result)));
    return out;
  }

  /**
   * Ranked results [offset, offset + count) of a search within one book, from the
   * GET /search/book/{id} endpoint BookStack added in v26.09. It applies the book in SQL to
   * pages and chapters (a {type:...} term can narrow them) and pages like /search, so every
   * match in the book can be reached. Returns null where the route does not exist: earlier
   * versions answer HTTP 404, while a book with no matches answers 200 with none.
   */
  private async searchInBook(query: string, bookId: number, offset: number, count: number): Promise<SearchWindow | null> {
    try {
      return await this.searchWindow(query, offset, count, `/search/book/${bookId}`);
    } catch (error) {
      if (safeErrorDetails(error).status === 404) return null;
      throw error;
    }
  }

  /** One BookStack search page, from /search or a scoped search path. `count` must be 1-100. */
  private async fetchSearchPage(query: string, page: number, count: number, path = '/search'): Promise<{ results: SearchResult[]; total?: number }> {
    const params: Record<string, string | number> = { query, count };
    if (page > 1) params.page = page;
    const response = await this.client.get(path, { params });
    const body = response.data;
    const results: SearchResult[] = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : [];
    return { results, total: typeof body?.total === 'number' ? body.total : undefined };
  }

  /**
   * Ranked results [offset, offset + count) of a search, BookStack's total and whether
   * results follow. On a BookStack that pages each content type separately (before v25.11),
   * that window is taken from each type's ranked results, so up to `count` results of each
   * type are returned.
   *
   * `bookPath` reads a book search (GET /search/book/{id}) instead of /search. That route
   * exists only from v26.09, which ranks all types together, so per-type paging is never
   * looked for there.
   */
  private async searchWindow(query: string, offset: number, count: number, bookPath?: string): Promise<SearchWindow> {
    const path = bookPath ?? '/search';
    // The common case, a window that is exactly one BookStack page, is one request. The page
    // is returned whole: if it holds more than `count`, BookStack paged per type, and every
    // result in it is in that type's window. Cutting it would lose them for good, because
    // the next offset asks for the next page of each type.
    if (count <= SEARCH_PAGE_MAX && offset % count === 0) {
      const { results, total } = await this.fetchSearchPage(query, offset / count + 1, count, path);
      return { results, total, more: searchHasMore(results, !bookPath && results.length > count, offset, count, total) };
    }
    const firstPage = Math.floor(offset / SEARCH_PAGE_MAX) + 1;
    const lastPage = Math.floor((offset + count - 1) / SEARCH_PAGE_MAX) + 1;
    const collected: SearchResult[] = [];
    let perType = false;
    let total: number | undefined;
    let readToEnd = false;
    for (let page = firstPage; page <= lastPage; page++) {
      const fetched = await this.fetchSearchPage(query, page, SEARCH_PAGE_MAX, path);
      total = fetched.total ?? total;
      perType ||= !bookPath && fetched.results.length > SEARCH_PAGE_MAX;
      collected.push(...fetched.results);
      if (isLastSearchPage(fetched.results, page, SEARCH_PAGE_MAX, fetched.total)) {
        readToEnd = true;
        break;
      }
    }
    const unique = unseenSearchResults(collected);
    const start = offset - (firstPage - 1) * SEARCH_PAGE_MAX;
    // No page held more than 100. Read from BookStack's first page, that means its pages
    // split one ranked list, whichever way it pages. A later page with several types in it
    // does not show which way, so ask.
    if (!bookPath && !perType && firstPage > 1 && new Set(unique.map((result) => result.type)).size > 1) {
      perType = await this.searchPagesPerType(query);
    }
    let results: SearchResult[];
    if (perType) {
      const rankInType = new Map<string, number>();
      results = unique.filter((result) => {
        const rank = rankInType.get(result.type) ?? 0;
        rankInType.set(result.type, rank + 1);
        return rank >= start && rank < start + count;
      });
    } else {
      results = unique.slice(start, start + count);
    }
    // In one ranked list, results follow the window whenever BookStack has pages after the
    // last one read, even if the window is short: when the ranking shifts between requests,
    // a result can come on two pages and is kept once.
    const more = (!perType && !readToEnd) || searchHasMore(results, perType, offset, count, total);
    return { results, total, more };
  }

  /**
   * Whether BookStack pages search results per content type, as before v25.11. Asked only
   * for a query that matches more than one type: a page of one result then holds one of
   * each type, where a BookStack that ranks all types together returns one.
   */
  private async searchPagesPerType(query: string): Promise<boolean> {
    return (await this.fetchSearchPage(query, 1, 1)).results.length > 1;
  }

  /**
   * For BookStack before v26.09, which has no book search route (see searchInBook) and
   * whose search has no book filter (it ignores {book_id:N} and searches the whole wiki):
   * read the ranked wiki-wide results a page at a time and keep those in the book, until
   * the requested window is filled, the results run out, or
   * BOOK_FILTER_SCAN_LIMIT results have been checked. Every result returned belongs to
   * the book; matches ranked below the scan limit are missed, which `truncated` reports.
   * The scan reads pages in the same order on every call, so `offset` within the book is
   * stable whether BookStack ranks all types together or pages each type separately.
   *
   * `total`, the number of matches in the book, is known only when the scan reached the end
   * of BookStack's results and checked as many as BookStack counts. When the ranking shifts
   * between requests, a result can move from a page not yet read to one already read, and is
   * never checked. Otherwise `more` says whether the window was filled, so more matches may
   * follow; when the scan limit stopped it short, paging on cannot find more.
   */
  private async searchWithinBook(query: string, bookId: number, offset: number, count: number): Promise<SearchWindow & {
    scanned: number;
    truncated: boolean;
  }> {
    const wanted = offset + count;
    const seen = new Set<string>();
    const matches: SearchResult[] = [];
    let scanned = 0;
    let exhausted = false;
    // BookStack's count of matches across the wiki, from the last page read.
    let wikiTotal: number | undefined;
    // The page cap also ends the scan if BookStack keeps answering with results already seen.
    const maxPages = Math.ceil(BOOK_FILTER_SCAN_LIMIT / SEARCH_PAGE_MAX);
    for (let page = 1; page <= maxPages && scanned < BOOK_FILTER_SCAN_LIMIT && matches.length < wanted; page++) {
      const { results, total } = await this.fetchSearchPage(query, page, SEARCH_PAGE_MAX);
      wikiTotal = total ?? wikiTotal;
      const fresh = unseenSearchResults(results, seen);
      // A page can hold 100 results of each type when BookStack pages per type, so the limit
      // is applied to results checked, not to pages read.
      const checked = fresh.slice(0, BOOK_FILTER_SCAN_LIMIT - scanned);
      for (const result of checked) {
        scanned++;
        if (Number(result.book_id) === bookId) matches.push(result);
      }
      // Before v25.11, BookStack's total adds up the matches of each type while a page holds
      // up to 100 of each, so the last page can be full. Having checked as many results as
      // BookStack counts also means the results ran out.
      const checkedTotal = total !== undefined && scanned >= total;
      if (checked.length === fresh.length && (checkedTotal || isLastSearchPage(results, page, SEARCH_PAGE_MAX, total))) {
        exhausted = true;
        break;
      }
    }
    const checkedAll = exhausted && (wikiTotal === undefined || scanned >= wikiTotal);
    return {
      results: matches.slice(offset, wanted),
      total: checkedAll ? matches.length : undefined,
      more: exhausted ? matches.length > wanted : matches.length >= wanted,
      scanned,
      truncated: !exhausted && matches.length < wanted,
    };
  }

  async getBooks(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Book>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/books', { params });
    const data = response.data;
    
    return {
      ...data,
      data: data.data.map((book: Book) => this.enhanceBookResponse(book))
    };
  }

  async getBook(id: number, options?: { includeContents?: boolean }): Promise<any> {
    const response = await this.client.get(`/books/${id}`);
    const book = this.enhanceBookResponse(response.data);
    // BookStack always returns the whole contents tree; dropping it here only
    // shrinks the tool response, for callers that want the metadata or tags.
    if (options?.includeContents === false) delete book.contents;
    return book;
  }

  async getPages(options?: {
    bookId?: number;
    chapterId?: number;
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Page>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };

    const filter: Record<string, any> = { ...options?.filter };
    if (options?.bookId) filter.book_id = options.bookId;
    if (options?.chapterId) filter.chapter_id = options.chapterId;
    this.applyFilters(params, filter);

    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/pages', { params });
    const data = response.data;

    return {
      ...data,
      data: await Promise.all(data.data.map((page: Page) => this.enhancePageListItem(page)))
    };
  }

  private async enhancePageListItem(page: Page): Promise<any> {
    const url = await this.generatePageUrl(page);

    // List responses from BookStack don't include html/markdown/text/raw_html, but strip
    // defensively and never embed full content here — use get_page for that.
    const { html: _h, markdown: _m, text: _t, raw_html: _r, ...pageMeta } = page as any;

    const out: any = { ...pageMeta, url };
    if (page.text) {
      out.content_preview = page.text.length > 200 ? `${page.text.substring(0, 200)}...` : page.text;
    }
    return out;
  }

  async getPage(id: number, options?: {
    format?: PageContentFormat;
    offset?: number;
    limit?: number;
    /** false returns the page's metadata and content_total_chars without the body. */
    includeContent?: boolean;
  }): Promise<any> {
    const response = await this.client.get(`/pages/${id}`);
    const pageData = response.data;

    // BookStack stores either markdown or html depending on the editor used to
    // author the page. If markdown was requested but the page was authored in
    // the WYSIWYG editor, page.markdown comes back empty. Fall back to the
    // server-side HTML→markdown export so the caller still gets usable content.
    // The export needs the "Export Content" permission; without it, or if it comes
    // back empty, enhancePageResponse returns the page's HTML instead.
    const requestedFormat = options?.format ?? 'markdown';
    let markdownExportProblem: MarkdownExportProblem | undefined;
    let contentNote: string | undefined;
    if (requestedFormat === 'markdown' && !pageData.markdown) {
      try {
        // As text: the default JSON parsing would turn an export that happens to be valid
        // JSON into an object.
        const exportResponse = await this.client.get(`/pages/${id}/export/markdown`, { responseType: 'text' });
        if (hasNonBlankText(exportResponse.data)) {
          pageData.markdown = exportResponse.data;
          // WYSIWYG pages say by their editor that Markdown is an export; a Markdown-editor
          // page holding only HTML does not. An empty Markdown page has no HTML to replace.
          if (pageData.editor === 'markdown' && (hasNonBlankText(pageData.raw_html) || hasNonBlankText(pageData.html))) {
            contentNote = MARKDOWN_EDITOR_EXPORT_NOTE;
          }
        } else {
          markdownExportProblem = 'empty';
        }
      } catch (error) {
        if (safeErrorDetails(error).status === 403) {
          markdownExportProblem = 'refused';
          logExportRefusalOnce(this.baseUrl);
        } else {
          markdownExportProblem = 'failed';
          logSafeError(`Markdown export fallback failed for page ${id}`, error);
        }
      }
    }

    // BookStack's page read never includes the plain-text body (Page hides `text`
    // and forJsonDisplay only reveals html and markdown), so format "text" came
    // back empty. Use BookStack's own plain-text export, which starts with the
    // page name; if that fails, strip tags from the rendered HTML.
    if (requestedFormat === 'text' && typeof pageData.text !== 'string') {
      try {
        const exportResponse = await this.client.get(`/pages/${id}/export/plaintext`, { responseType: 'text' });
        if (typeof exportResponse.data === 'string') pageData.text = exportResponse.data;
      } catch (error) {
        if (safeErrorDetails(error).status === 403) logExportRefusalOnce(this.baseUrl);
        else logSafeError(`Plain-text export failed for page ${id}`, error);
      }
      if (typeof pageData.text !== 'string') {
        const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
        pageData.text = stripHtml(pageData.html || '')
          .replace(/&(?:amp|lt|gt|quot|#39);/g, entity => entities[entity])
          .replace(/[ \t]+/g, ' ')
          .trim();
      }
    }

    return await this.enhancePageResponse(pageData, { ...options, markdownExportProblem, contentNote });
  }

  async getChapters(bookId?: number, offset = 0, count = 50): Promise<any> {
    const params: any = { offset, count };
    if (bookId) params['filter[book_id]'] = bookId;

    const response = await this.client.get('/chapters', { params });
    const data = response.data;

    return {
      ...data,
      data: await Promise.all(data.data.map((chapter: Chapter) => this.enhanceChapterResponse(chapter)))
    };
  }

  async getChapter(id: number): Promise<any> {
    const response = await this.client.get(`/chapters/${id}`);
    return await this.enhanceChapterResponse(response.data);
  }

  async listImages(options: { uploaded_to?: number; offset?: number; count?: number; sort?: string } = {}): Promise<any> {
    const params: any = { offset: options.offset ?? 0, count: Math.min(options.count ?? 50, 500) };
    if (options.sort) params.sort = options.sort;
    if (options.uploaded_to !== undefined) params['filter[uploaded_to]'] = options.uploaded_to;
    return (await this.client.get('/image-gallery', { params })).data;
  }

  async createImage(data: { file_path?: string; url?: string; name?: string; uploaded_to: number }): Promise<any> {
    if (!this.enableWrite) throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    if (!Number.isInteger(data.uploaded_to) || data.uploaded_to < 1) throw new PublicError('uploaded_to must be a positive page ID.');
    const source = await readImageSource({ ...data,
      allowLocalFiles: this.imageSourcePolicy.allowLocalImageFiles,
      allowedHosts: this.imageSourcePolicy.imageAllowedHosts
    });
    const form = new FormData();
    form.set('type', 'gallery');
    form.set('uploaded_to', String(data.uploaded_to));
    if (data.name !== undefined) form.set('name', data.name);
    form.set('image', new Blob([new Uint8Array(source.bytes)], { type: source.type }), source.filename);
    try {
      // Removing the JSON default lets Axios set the multipart boundary. Using
      // the existing client preserves token auth, TLS settings and retry limits.
      return (await this.client.post('/image-gallery', form, {
        headers: { 'Content-Type': undefined }, maxBodyLength: MAX_IMAGE_BYTES + 1024 * 1024
      })).data;
    } catch (error) {
      throw safeError(error, 'BookStack image upload failed');
    }
  }

  async deleteImage(id: number): Promise<any> {
    if (!this.enableWrite) throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    await this.client.delete(`/image-gallery/${id}`);
    return { deleted: true, id };
  }

  async createBook(data: {
    name: string;
    description?: string;
    description_html?: string;
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    const response = await this.client.post('/books', data);
    return this.enhanceBookResponse(response.data);
  }

  async createChapter(data: {
    book_id: number;
    name: string;
    description?: string;
    description_html?: string;
    tags?: Tag[];
  }, options?: { allowDuplicate?: boolean }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    // BookStack allows any number of chapters with one name in a book. A retried or
    // repeated create therefore adds a second chapter, and pages then get split
    // between the two. Check first unless the caller asked for a duplicate. Creates in
    // one book, and update_chapter renames into it, run one at a time through this
    // process, so two calls can't both pass the check; the key's "chapter-create:"
    // prefix keeps it apart from item edit locks.
    return await withEditLock(`${this.baseUrl}#chapter-create:${data.book_id}`, async () => {
      if (!options?.allowDuplicate) {
        const existing = await this.findChapterByName(data.book_id, data.name);
        if (existing) {
          const { url } = await this.enhanceChapterResponse(existing);
          throw new PublicError(
            `Book ${data.book_id} already has a chapter named ${JSON.stringify(existing.name)} ` +
            `(chapter id ${existing.id}, ${url}). Nothing was created. Use that chapter, ` +
            `or pass allow_duplicate: true to create another chapter with the same name.`
          );
        }
      }
      const response = await this.client.post('/chapters', data);
      return await this.enhanceChapterResponse(response.data);
    });
  }

  /**
   * The book's first chapter with this name, compared with sameEntityName. A rename
   * passes excludeId so the chapter being renamed is not counted. action words the
   * errors: the create or rename is never sent when this check fails.
   */
  private async findChapterByName(bookId: number, name: string, check: { action: 'create' | 'rename'; excludeId?: number } = { action: 'create' }): Promise<Chapter | undefined> {
    const outcome = check.action === 'create' ? 'Nothing was created.' : 'Nothing was changed.';
    let offset = 0;
    let total: unknown;
    for (let page = 0; page < CHAPTER_LIST_MAX_PAGES; page++) {
      let response;
      try {
        response = await this.client.get('/chapters', {
          params: { 'filter[book_id]': bookId, count: CHAPTER_LIST_PAGE_SIZE, offset }
        });
      } catch (error) {
        // Say what did not happen: the write is never sent when this check fails.
        const reason = safeError(error, 'BookStack request failed').message.replace(/\.$/, '');
        throw new PublicError(`Could not list book ${bookId}'s chapters to check for one with the same name: ${reason}. ${outcome}`);
      }
      const chapters: Chapter[] = Array.isArray(response.data?.data) ? response.data.data : [];
      const match = chapters.find(chapter =>
        (chapter?.book_id === undefined || Number(chapter.book_id) === bookId) &&
        (check.excludeId === undefined || Number(chapter?.id) !== check.excludeId) &&
        sameEntityName(chapter?.name, name));
      if (match) return match;
      offset += chapters.length;
      total = response.data?.total;
      // An instance can set a lower API_MAX_ITEM_COUNT, so a page shorter than the
      // count asked for is not the end of the list; the total says where it ends.
      const done = typeof total === 'number' ? offset >= total : chapters.length < CHAPTER_LIST_PAGE_SIZE;
      if (done || chapters.length === 0) return undefined;
    }
    throw new PublicError(
      `Book ${bookId} has ${typeof total === 'number' ? total : `more than ${offset}`} chapters and only the first ` +
      `${offset} were checked for one with the same name. ${outcome} Pass allow_duplicate: true to ${check.action} the chapter without the check.`
    );
  }

  async updateBook(id: number, data: {
    name?: string;
    description?: string;
    description_html?: string;
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    const response = await withEditLock(this.itemLockKey('book', id), () => this.client.put(`/books/${id}`, data));
    return this.enhanceBookResponse(response.data);
  }

  async updateChapter(id: number, data: {
    name?: string;
    description?: string;
    description_html?: string;
    book_id?: number;
    priority?: number;
    tags?: Tag[];
  }, options?: { allowDuplicate?: boolean }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    // The item lock is taken around the save only, so a rename waits for the book's
    // chapter-create lock first and then for the chapter, never the other way round.
    const save = async () => {
      const response = await withEditLock(this.itemLockKey('chapter', id), () => this.client.put(`/chapters/${id}`, data));
      return await this.enhanceChapterResponse(response.data);
    };
    const name = data.name;
    if (name === undefined || options?.allowDuplicate) return await save();

    // A rename can give a book two chapters with one name, as a repeated create
    // can, so it gets the same check against the book's other chapters. Keeping the
    // current name (or changing only its case or spacing) is not a rename; nor is a
    // move, which is not checked.
    let current: any;
    try {
      current = (await this.client.get(`/chapters/${id}`)).data;
    } catch (error) {
      const reason = safeError(error, 'BookStack request failed').message.replace(/\.$/, '');
      throw new PublicError(`Could not read chapter ${id} to check its new name: ${reason}. Nothing was changed.`);
    }
    if (sameEntityName(current?.name, name)) return await save();
    const bookId = Number(data.book_id ?? current?.book_id);
    if (!Number.isInteger(bookId) || bookId < 1) {
      throw new PublicError(
        `BookStack did not return chapter ${id}'s book, so its new name could not be checked. Nothing was changed. ` +
        `Pass allow_duplicate: true to rename the chapter without the check.`
      );
    }
    // The same per-book lock as createChapter, so a create and a rename to one name
    // through this process cannot both pass the check.
    return await withEditLock(`${this.baseUrl}#chapter-create:${bookId}`, async () => {
      const existing = await this.findChapterByName(bookId, name, { action: 'rename', excludeId: id });
      if (existing) {
        const { url } = await this.enhanceChapterResponse(existing);
        throw new PublicError(
          `Book ${bookId} already has another chapter named ${JSON.stringify(existing.name)} ` +
          `(chapter id ${existing.id}, ${url}). Nothing was changed. Choose another name, ` +
          `or pass allow_duplicate: true to rename the chapter anyway.`
        );
      }
      return await save();
    });
  }

  /**
   * BookStack v23.08+ applies priority on create, so it is sent with the page rather than
   * through a second update. The saved priority is still checked: BookStack before v23.08
   * drops the field on create and update alike, and a book with an automatic sort rule
   * renumbers its pages after every save. A follow-up update would not help in either
   * case, so a mismatch is reported in `warning` rather than retried.
   */
  async createPage(data: {
    name: string;
    html?: string;
    markdown?: string;
    book_id: number;
    chapter_id?: number;
    priority?: number;
    changelog?: string;
    tags?: Tag[];
  }, options?: { includeContent?: boolean }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    const response = await this.client.post('/pages', data);
    const page = response.data;
    const result = options?.includeContent !== false
      ? await this.pageWriteEcho(page)
      : await this.pageWriteReceipt(page);
    if (data.priority !== undefined && !priorityMatches(page?.priority, data.priority)) {
      // First, so it is seen before a long content echo.
      return {
        warning: `The page was created (do not create it again), but BookStack saved priority ` +
          `${page?.priority ?? 'none'}, not ${data.priority}. The usual causes are an automatic sort rule on ` +
          'the book, which reorders its pages on every save, or BookStack older than v23.08, which ignores ' +
          'priority; update_page cannot change it in either case.',
        ...result,
      };
    }
    return result;
  }

  async deleteBook(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/books/${id}`);
    return response.data;
  }

  async deleteChapter(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/chapters/${id}`);
    return response.data;
  }

  async deletePage(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await withEditLock(this.pageLockKey(id), () => this.client.delete(`/pages/${id}`));
    return response.data;
  }

  /**
   * BookStack's page update looks up any chapter_id it is sent, so chapter_id 0 gets
   * a 404 rather than a move. Sent book_id alone, it moves the page to that book's top
   * level when the page is somewhere else. So chapter_id 0 is sent as book_id instead:
   * the book_id given, or else the page's current book, read with one GET. Returns the
   * fields that override the caller's; other chapter_id values need none.
   */
  private async topLevelMove(id: number, data: { book_id?: number; chapter_id?: number }): Promise<{ book_id?: number; chapter_id?: undefined }> {
    if (data.chapter_id !== 0) return {};
    if (data.book_id !== undefined) return { chapter_id: undefined };
    const bookId = (await this.client.get(`/pages/${id}`)).data?.book_id;
    if (!Number.isInteger(bookId) || bookId < 1) {
      throw new PublicError(`Could not read the book of page ${id} to move it out of its chapter. Pass book_id with chapter_id 0.`);
    }
    return { book_id: bookId, chapter_id: undefined };
  }

  async updatePage(id: number, data: {
    name?: string;
    html?: string;
    markdown?: string;
    book_id?: number;
    chapter_id?: number;
    priority?: number;
    changelog?: string;
    tags?: Tag[];
  }, options?: { includeContent?: boolean }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    const response = await withEditLock(this.pageLockKey(id), async () =>
      this.client.put(`/pages/${id}`, { ...data, ...await this.topLevelMove(id, data) }));
    const page = response.data;
    const result = options?.includeContent !== false
      ? await this.pageWriteEcho(page)
      : await this.pageWriteReceipt(page);
    // Checked as in createPage, and for the same reasons not retried.
    if (data.priority !== undefined && !priorityMatches(page?.priority, data.priority)) {
      return {
        warning: `The update was saved, but BookStack returned the page with priority ` +
          `${page?.priority ?? 'none'}, not ${data.priority}. The usual causes are an automatic sort rule on ` +
          'the book, which reorders its pages on every save, or BookStack older than v23.08, which ignores ' +
          'priority; sending priority again will not change it.',
        ...result,
      };
    }
    return result;
  }

  /**
   * Replace exactly one literal occurrence of oldText in a page's stored source.
   *
   * Reads /pages/{id} directly rather than through getPage(), which can substitute
   * an HTML-to-Markdown export and paginates. Pages with stored Markdown are edited
   * and saved as markdown; others as their stored raw_html, never the rendered html,
   * whatever the editor column says (see readEditableSource).
   * Only the source and an optional changelog are sent, so name, tags, template
   * status and location are untouched.
   *
   * BookStack's API has no conditional update, so the page is read again just
   * before saving and the save is refused if revision_count or updated_at moved.
   * This narrows the window for a concurrent edit to be overwritten; it does not
   * close it. Writes to the same page through this process (replace_in_page,
   * update_page, update_tags, delete_page) are serialized.
   *
   * The save is never resent as-is. A 429 on it means BookStack did not apply it,
   * so the whole read, check and recompute sequence runs again after the server's
   * Retry-After delay, at most SAVE_429_ATTEMPTS times; an edit made by another
   * client during the wait is read and kept. Any other failure of the save (a
   * timeout, a 5xx) may or may not have been applied, so it is reported, not retried.
   */
  async replaceInPage(id: number, data: {
    old_text?: string;
    new_text?: string;
    edits?: PageEdit[];
    changelog?: string;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const edits = normalizeEdits(data);
    return await withEditLock(this.pageLockKey(id), () => retryReadModifyWrite('replace_in_page', 'page',
      () => this.replaceInPageOnce(id, edits, data.changelog, data.edits !== undefined)));
  }

  /** The edit lock key for a page, shared by every page write from this process. */
  private pageLockKey(id: number): string {
    return `${this.baseUrl}#${id}`;
  }

  /**
   * The edit lock key for a taggable item: the page lock for pages, otherwise a key
   * that names the type, shared by its update tool and update_tags.
   */
  private itemLockKey(type: TaggableType, id: number): string {
    return type === 'page' ? this.pageLockKey(id) : `${this.baseUrl}#${type}:${id}`;
  }

  /**
   * Add and remove tags on a page, book, chapter or shelf without the caller
   * resending the whole list: reads the current tags, merges the change with
   * mergeTags, and saves only the tags. Nothing is saved when the merge leaves the
   * list unchanged.
   *
   * A PUT that carries only tags leaves everything else alone: BaseRepo::update
   * fills only the validated fields sent, keeps the description unless
   * description or description_html is sent, and PageRepo::update keeps page
   * content unless html or markdown is sent. BookshelfRepo::update reassigns a
   * shelf's books only when the request has books.
   *
   * PageRepo has kept the content that way since BookStack v21.08. Before that it
   * saved a page sent without html or markdown with empty HTML, and stored no
   * revision for it, so tags-only saves of pages need v21.08 or later (TOOLS.md).
   *
   * The read and save run under the item's edit lock: for pages the page edit lock
   * every page write from this process takes, otherwise the lock update_book,
   * update_chapter or update_shelf takes. So neither another update_tags call nor
   * a full-list save from this process can land between the read and the save.
   * Another BookStack client still can. A 429 on the save re-reads and re-merges
   * rather than resending the list.
   *
   * If the save response lists tags that differ from the ones sent (BookStack cut
   * or changed a value on save), the result carries a warning.
   */
  async updateTags(type: TaggableType, id: number, changes: TagChanges): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    if (!Object.hasOwn(TAGGABLE_PATHS, type)) {
      throw new PublicError(`type must be one of ${Object.keys(TAGGABLE_PATHS).join(', ')}.`);
    }
    if (!Number.isInteger(id) || id < 1) throw new PublicError('id must be a positive integer.');
    // Validate before any request, so a bad change never reaches BookStack.
    normalizeTagChanges(changes);
    return await withEditLock(this.itemLockKey(type, id), () => retryReadModifyWrite('update_tags', type,
      () => this.updateTagsOnce(type, id, changes)));
  }

  /** One read, merge and save. Throws SaveRateLimited if the save got a 429. */
  private async updateTagsOnce(type: TaggableType, id: number, changes: TagChanges): Promise<any> {
    const path = `/${TAGGABLE_PATHS[type]}/${id}`;
    const item = (await this.client.get(path)).data;
    const before = plainTags(item?.tags);
    if (!before) {
      throw new PublicError(`BookStack did not return the ${type}'s tags, so they cannot be merged safely. Nothing was saved.`);
    }
    const { tags, notFound } = mergeTags(before, changes);
    const changed = !sameTags(before, tags);
    let saved = item;
    if (changed) {
      try {
        // retryOn429: false so the adapter never resends a list merged from a read
        // that may be stale by then; updateTags re-reads instead.
        saved = (await this.client.put(path, { tags }, { retryOn429: false })).data;
      } catch (error) {
        if (error instanceof BookStackRateLimitError) throw new SaveRateLimited(error.retryAfterMs);
        throw error;
      }
    }
    const savedTags = changed ? plainTags(saved?.tags) : null;
    const result: Record<string, unknown> = {
      type,
      id: item.id ?? id,
      name: item.name,
      changed,
      before,
      after: changed ? savedTags ?? tags : before,
    };
    if (notFound.length > 0) result.not_found = notFound;
    const warnings: string[] = [];
    // The response lists the tags as saved. Order is not compared: only a changed
    // name or value matters, such as one cut short by a narrower column.
    if (savedTags && !sameTagSet(savedTags, tags)) {
      warnings.push('BookStack saved tags that differ from the ones sent; see after.');
    }
    // A tags-only page update increments revision_count once. A larger jump means
    // another save landed between the read and this one, possibly with other tags.
    if (changed && type === 'page' && typeof item.revision_count === 'number' &&
        typeof saved?.revision_count === 'number' && saved.revision_count > item.revision_count + 1) {
      warnings.push(`revision_count moved from ${item.revision_count} to ${saved.revision_count}; ` +
        'another edit may have been saved concurrently. Check the page tags.');
    }
    if (warnings.length > 0) result.warning = warnings.join(' ');
    const target = { ...item, ...saved };
    result.url = type === 'page' ? await this.generatePageUrl(target)
      : type === 'chapter' ? await this.generateChapterUrl(target)
      : type === 'book' ? this.generateBookUrl(target)
      : this.generateShelfUrl(target);
    return result;
  }

  /** One read, check, recompute and save. Throws SaveRateLimited if the save got a 429. */
  private async replaceInPageOnce(id: number, edits: PageEdit[], changelog: string | undefined, batch: boolean): Promise<any> {
    const page = (await this.client.get(`/pages/${id}`)).data;
    const source = readEditableSource(page);
    // Every edit is located in the source as read, before any is applied, so one
    // edit can't create or destroy another's match. All must match exactly once and
    // none may overlap, or nothing is saved.
    const located = locateEdits(source.content, edits);
    const changes = located.filter(edit => edit.old_text !== edit.new_text);
    const base = {
      id: page.id,
      name: page.name,
      format: source.field,
      revision_count: page.revision_count,
      ...(batch ? { edits: changes.length } : {}),
    };
    if (changes.length === 0) {
      return { ...base, replaced: false, updated_at: page.updated_at, url: await this.generatePageUrl(page) };
    }
    // String concatenation, not String.replace: '$&', '$1' and friends in
    // new_text are literal text, not replacement patterns. Applied from the end of
    // the source backwards, so earlier positions stay valid.
    let updated = source.content;
    for (const edit of [...changes].sort((a, b) => b.index - a.index)) {
      updated = updated.slice(0, edit.index) + edit.new_text + updated.slice(edit.index + edit.old_text.length);
    }
    // PHP's empty('0') is true, so BookStack would store "0" as an empty page.
    if (updated === '0') {
      throw new PublicError('The edit would leave the page source as "0", which BookStack stores as an empty page. Refusing.');
    }

    const current = (await this.client.get(`/pages/${id}`)).data;
    if (current.revision_count !== page.revision_count || current.updated_at !== page.updated_at) {
      throw new PublicError(
        'The page changed while the edit was being prepared (revision ' +
        `${page.revision_count} -> ${current.revision_count}). Nothing was saved; read the page and retry.`
      );
    }

    const body: Record<string, string> = { [source.field]: updated };
    if (changelog) body.changelog = changelog;
    let saved: any;
    try {
      // retryOn429: false so the adapter never resends this body after a delay in
      // which the page may have changed; replaceInPage re-reads instead.
      saved = (await this.client.put(`/pages/${id}`, body, { retryOn429: false })).data;
    } catch (error) {
      if (error instanceof BookStackRateLimitError) throw new SaveRateLimited(error.retryAfterMs);
      throw error;
    }
    const result: Record<string, unknown> = {
      ...base,
      replaced: true,
      revision_count: saved.revision_count,
      updated_at: saved.updated_at,
      url: await this.generatePageUrl(saved),
    };
    // BookStack increments revision_count once per update. A larger jump means
    // another save landed between the check above and this one.
    if (typeof page.revision_count === 'number' && saved.revision_count !== page.revision_count + 1) {
      result.warning = `revision_count moved from ${page.revision_count} to ${saved.revision_count}; ` +
        'another edit may have been saved concurrently. Check the page revisions.';
    }
    return result;
  }

  /**
   * The response for a PDF or ZIP export: BookStack's web download URL for the item at
   * itemPath, not the file itself. Opening the URL needs a BookStack browser login.
   */
  private webExportResponse(format: 'pdf' | 'zip', itemPath: string, slug: string, item: Record<string, unknown>) {
    return {
      format,
      filename: `${slug}.${format}`,
      download_url: `${this.baseUrl}${itemPath}/export/${format}`,
      content_type: format === 'pdf' ? 'application/pdf' : 'application/zip',
      export_success: true,
      ...item,
      direct_download: true,
      note: "This is a direct link to BookStack's web export. You may need to be logged in to BookStack to access it."
    };
  }

  async exportPage(id: number, format: 'html' | 'pdf' | 'markdown' | 'plaintext' | 'zip'): Promise<any> {
    try {
      // For binary formats (PDF, ZIP), return BookStack web URL using slugs
      if (format === 'pdf' || format === 'zip') {
        // Only the page and book slugs and names are needed. Read /pages/{id} directly:
        // getPage() defaults to Markdown, which for a WYSIWYG page adds an
        // /export/markdown request (refused without Export Content) and a URL lookup.
        const page = (await this.client.get(`/pages/${id}`)).data;
        const book = await this.getBook(page.book_id);
        
        return this.webExportResponse(format, `/books/${book.slug}/page/${page.slug}`, page.slug, {
          page_id: id, page_name: page.name, book_name: book.name
        });
      } else {
        // For text formats, fetch the content via API
        const response = await this.client.get(`/pages/${id}/export/${format}`, { responseType: 'text' });
        
        // For text formats, validate and return as string
        if (!response.data) {
          throw new PublicError(`Empty ${format} content returned from BookStack API`);
        }
        
        return response.data;
      }
    } catch (error) {
      logSafeError(`Export error for page ${id}`, error);
      throw safeError(error, `Failed to export page ${id} as ${format}`);
    }
  }

  async exportBook(id: number, format: 'html' | 'pdf' | 'markdown' | 'plaintext' | 'zip'): Promise<any> {
    // For binary formats (PDF, ZIP), return BookStack web URL using slug
    if (format === 'pdf' || format === 'zip') {
      // First fetch the book data to get slug
      const book = await this.getBook(id);
      
      return this.webExportResponse(format, `/books/${book.slug}`, book.slug, {
        book_id: id, book_name: book.name
      });
    }
    
    // For text formats, fetch the content via API
    // Read as text, so an export that reads as JSON, such as "0" for an empty book named 0,
    // is not parsed into a value and taken for empty.
    const response = await this.client.get(`/books/${id}/export/${format}`, { responseType: 'text' });
    // Refused as for a page: BookStack's export always holds at least the book's name.
    if (!response.data) {
      throw new PublicError(`Empty ${format} content returned from BookStack API`);
    }
    return response.data;
  }

  async exportChapter(id: number, format: 'html' | 'pdf' | 'markdown' | 'plaintext' | 'zip'): Promise<any> {
    // For binary formats (PDF, ZIP), return BookStack web URL using slugs
    if (format === 'pdf' || format === 'zip') {
      // Read /chapters/{id} directly: getChapter() also resolves the chapter's URL,
      // which can sweep /books for slugs that getBook() below returns anyway.
      const chapter = (await this.client.get(`/chapters/${id}`)).data;
      const book = await this.getBook(chapter.book_id);
      
      return this.webExportResponse(format, `/books/${book.slug}/chapter/${chapter.slug}`, chapter.slug, {
        chapter_id: id, chapter_name: chapter.name, book_name: book.name
      });
    }
    
    // For text formats, fetch the content via API
    // Read as text, as for a book.
    const response = await this.client.get(`/chapters/${id}/export/${format}`, { responseType: 'text' });
    // Refused as for a page: BookStack's export always holds at least the chapter's name.
    if (!response.data) {
      throw new PublicError(`Empty ${format} content returned from BookStack API`);
    }
    return response.data;
  }

  async getRecentChanges(options?: {
    type?: 'all' | 'page' | 'book' | 'chapter';
    limit?: number;
    days?: number;
  }): Promise<any> {
    const limit = options?.limit ?? 20;
    const days = options?.days ?? 30;
    const type = options?.type || 'all';
    // The tool schema enforces these too. Checked here as well because an
    // out-of-range `days` makes the Date below invalid (toISOString throws) or
    // yields a year BookStack cannot parse, and a bad `limit` would slice wrongly.
    if (!Number.isInteger(limit) || limit < 1 || limit > RECENT_CHANGES_MAX_LIMIT) {
      throw new PublicError(`limit must be a whole number from 1 to ${RECENT_CHANGES_MAX_LIMIT}.`);
    }
    if (!Number.isInteger(days) || days < 1 || days > RECENT_CHANGES_MAX_DAYS) {
      throw new PublicError(`days must be a whole number from 1 to ${RECENT_CHANGES_MAX_DAYS}.`);
    }

    // Threshold as a UTC calendar date (YYYY-MM-DD), computed entirely in UTC so
    // it does not shift a day with the MCP server's local timezone. BookStack
    // compares the bare date with its stored update times as they are, which are
    // in its own time zone (APP_TIMEZONE, UTC by default), so the window starts
    // at midnight there.
    const dateFilter = new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);

    // Use each type's listing endpoint, not `/search`: a filter-only search has
    // no ORDER BY, so finding the newest meant reading the whole window (many
    // count=100 pages against the shared token's rate limit). Listing endpoints
    // sort and filter in the database, and `filter[updated_at:gte]` is the same
    // `updated_at >= date` test as `{updated_after:}`. Each type's first `limit`
    // rows are exactly its newest, so the newest `limit` overall are among them:
    // one request per type, four for `all`, whatever the window holds. BookStack
    // ignores unknown filter fields (returning everything); all four endpoints
    // list `updated_at`. As with search, draft pages are visible only to the
    // API user who owns them.
    const types: RecentChangesType[] = type === 'all'
      ? ['page', 'chapter', 'book', 'bookshelf']
      : [type];
    const lists = await Promise.all(types.map(async (entityType) => {
      const response = await this.client.get(RECENT_CHANGES_SOURCES[entityType], {
        params: { count: limit, sort: '-updated_at', 'filter[updated_at:gte]': dateFilter }
      });
      const data = response.data;
      const items: any[] = Array.isArray(data?.data) ? data.data : [];
      return {
        entityType,
        total: typeof data?.total === 'number' ? data.total : items.length,
        // Listing rows carry no content, but strip defensively so a full body
        // can never land in this compact list (use get_page for content).
        items: items.map(({ html: _h, markdown: _m, text: _t, raw_html: _r, ...meta }) =>
          ({ ...meta, type: entityType }) as SearchResult)
      };
    }));
    const newest = lists
      .flatMap((list) => list.items)
      .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
      .slice(0, limit);

    // URL enhancement resolves a book slug per page/chapter, but getBookSlug
    // bulk-warms its shared cache once, so this is +1 request at most, not N+1.
    const results = await Promise.all(
      newest.map(async (item) => ({ ...item, url: await this.generateContentUrl(item) }))
    );

    const out: any = {
      date_threshold: dateFilter,
      type,
      // The match count for the window; results holds the newest `limit`.
      total: lists.reduce((sum, list) => sum + list.total, 0),
      returned: results.length,
      results
    };
    if (type === 'all') {
      out.totals = Object.fromEntries(lists.map((list) => [list.entityType, list.total]));
    }
    return out;
  }

  // Shelves (Book Collections) Management
  async getShelves(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Shelf>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/shelves', { params });
    const data = response.data;
    
    return {
      ...data,
      data: data.data.map((shelf: Shelf) => this.enhanceShelfResponse(shelf))
    };
  }

  async getShelf(id: number): Promise<any> {
    const response = await this.client.get(`/shelves/${id}`);
    return this.enhanceShelfResponse(response.data);
  }

  async createShelf(data: {
    name: string;
    description?: string;
    description_html?: string;
    books?: number[];
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    const response = await this.client.post('/shelves', data);
    return this.enhanceShelfResponse(response.data);
  }

  async updateShelf(id: number, data: {
    name?: string;
    description?: string;
    description_html?: string;
    books?: number[];
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    checkTagListLengths(data.tags);
    const response = await withEditLock(this.itemLockKey('shelf', id), () => this.client.put(`/shelves/${id}`, data));
    return this.enhanceShelfResponse(response.data);
  }

  async deleteShelf(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/shelves/${id}`);
    return response.data;
  }

  // Attachments Management
  async getAttachments(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Attachment>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/attachments', { params });
    const data = response.data;
    
    return {
      ...data,
      data: data.data.map((attachment: Attachment) => ({
        ...attachment,
        download_url: `${this.baseUrl}/attachments/${attachment.id}`
      }))
    };
  }

  /**
   * BookStack's attachment read puts the link URL in `content` for a link attachment
   * and the whole file, base64-encoded, for a file attachment. The file is left out
   * unless asked for, because a large one floods the caller's context; a link's URL
   * is returned as `link`, the name create_attachment and update_attachment use.
   *
   * The read is cut off at ATTACHMENT_READ_MAX_BYTES, so this server never downloads
   * much more of a file than include_content can return. A file over that comes back
   * without size_bytes (see getAttachmentTooLargeToRead).
   */
  async getAttachment(id: number, options?: { includeContent?: boolean }): Promise<any> {
    let response;
    try {
      response = await this.client.get(`/attachments/${id}`, { maxContentLength: ATTACHMENT_READ_MAX_BYTES });
    } catch (error) {
      if (!exceededMaxContentLength(error)) throw error;
      return await this.getAttachmentTooLargeToRead(id, options);
    }
    const { content, ...attachment } = response.data ?? {};
    const result: Record<string, any> = {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
    if (typeof content !== 'string') return result;
    if (attachment.external) {
      result.link = content;
      return result;
    }
    const size = Buffer.byteLength(content, 'base64');
    result.size_bytes = size;
    if (options?.includeContent) {
      if (size > MAX_ATTACHMENT_CONTENT_BYTES) {
        throw new PublicError(
          `Attachment ${attachment.id ?? id} is ${formatMiB(size)} (${size} bytes); include_content returns files ` +
          `up to ${formatMiB(MAX_ATTACHMENT_CONTENT_BYTES)} (${MAX_ATTACHMENT_CONTENT_BYTES} bytes). ` +
          `Call get_attachment without include_content for its details and download_url.`
        );
      }
      result.content = content;
      result.content_encoding = 'base64';
    }
    return result;
  }

  /**
   * A file attachment whose read went over ATTACHMENT_READ_MAX_BYTES, so its file is larger
   * than include_content returns and was not downloaded to measure. Its details come from the
   * attachment list, which BookStack sends without the file. They are the list's fields: no
   * links, and created_by and updated_by as user IDs. size_note stands in for size_bytes.
   */
  private async getAttachmentTooLargeToRead(id: number, options?: { includeContent?: boolean }): Promise<any> {
    const limit = `${formatMiB(MAX_ATTACHMENT_CONTENT_BYTES)} (${MAX_ATTACHMENT_CONTENT_BYTES} bytes)`;
    if (options?.includeContent) {
      throw new PublicError(
        `Attachment ${id} is larger than ${limit}; include_content returns files up to that size. ` +
        `Call get_attachment without include_content for its details and download_url.`
      );
    }
    const response = await this.client.get('/attachments', { params: { 'filter[id]': id, count: 1 } });
    const listed = Array.isArray(response.data?.data) ? response.data.data : [];
    const attachment = listed.find((item: any) => Number(item?.id) === id);
    if (!attachment) {
      throw new PublicError(`Attachment ${id} is larger than ${limit}, and BookStack did not list its details.`);
    }
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`,
      size_note: `Larger than ${limit}, so the file was not downloaded and its exact size is not known.`
    };
  }

  async createAttachment(data: {
    uploaded_to: number;
    name: string;
    link?: string;
    // Note: File uploads would require multipart/form-data which is complex via this interface
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/attachments', data);
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  /**
   * Upload a file attachment (multipart). The POST is never resent automatically:
   * a 429 is reported to the caller instead, which keeps the upload slot and can
   * try again, so a retry can never create a second copy of the attachment.
   */
  async createFileAttachment(data: {
    uploaded_to: number;
    name: string;
    file: { bytes: Buffer; fileName: string };
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const form = new FormData();
    form.set('name', data.name);
    form.set('uploaded_to', String(data.uploaded_to));
    form.set('file', new Blob([new Uint8Array(data.file.bytes)]), data.file.fileName);
    const response = await this.client.post('/attachments', form, {
      headers: { 'Content-Type': undefined },
      maxBodyLength: data.file.bytes.length + 1024 * 1024,
      retryOn429: false
    });
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  async updateAttachment(id: number, data: {
    name?: string;
    link?: string;
    uploaded_to?: number;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/attachments/${id}`, data);
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  async deleteAttachment(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/attachments/${id}`);
    return response.data;
  }

  // Page revisions (BookStack v26.12+)
  async getRevisions(options?: {
    pageId?: number;
    offset?: number;
    count?: number;
    sort?: string;
  }): Promise<any> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.pageId) params['filter[page_id]'] = options.pageId;
    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/revisions', { params });
    return response.data;
  }

  async getRevision(id: number, options?: {
    format?: RevisionContentFormat;
    offset?: number;
    limit?: number;
  }): Promise<any> {
    const response = await this.client.get(`/revisions/${id}`);
    const { html, raw_html, markdown, text: _t, ...meta } = response.data;
    // Markdown is stored only when the revision was saved from Markdown, so the
    // raw source is the default that always has content.
    const format = options?.format ?? 'raw';
    const contentByFormat = { raw: raw_html, html, markdown };
    return {
      ...meta,
      content_format: format,
      ...sliceContent(contentByFormat[format] || '', options)
    };
  }

  async getRevisionChanges(id: number, options?: {
    offset?: number;
    limit?: number;
  }): Promise<any> {
    const response = await this.client.get(`/revisions/${id}/changes`);
    const { html_diff, ...meta } = response.data;
    return { id, ...meta, content_format: 'html_diff', ...sliceContent(html_diff || '', options) };
  }

  async restoreRevision(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    // The page lock is keyed by page, so look the page up before restoring.
    const revision = await this.client.get(`/revisions/${id}`);
    const pageId = revision.data.page_id;
    return await withEditLock(this.pageLockKey(pageId), async () => {
      await this.client.put(`/revisions/${id}`);
      return { restored: true, revision_id: id, page_id: pageId };
    });
  }

  // Comments (BookStack v25.11+)
  async getComments(options?: {
    pageId?: number;
    offset?: number;
    count?: number;
    sort?: string;
  }): Promise<any> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.pageId) params['filter[commentable_id]'] = options.pageId;
    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/comments', { params });
    return response.data;
  }

  async getComment(id: number): Promise<any> {
    const response = await this.client.get(`/comments/${id}`);
    return response.data;
  }

  async createComment(data: {
    page_id: number;
    html: string;
    parent_id?: number;
    content_ref?: string;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/comments', data);
    return response.data;
  }

  async updateComment(id: number, data: {
    html?: string;
    archived?: boolean;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/comments/${id}`, data);
    return response.data;
  }

  async deleteComment(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/comments/${id}`);
    return response.data;
  }

  // Recycle Bin
  async getRecycleBin(options?: {
    offset?: number;
    count?: number;
    sort?: string;
  }): Promise<any> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/recycle-bin', { params });
    return response.data;
  }

  async restoreFromRecycleBin(deletionId: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/recycle-bin/${deletionId}`);
    return response.data;
  }

  async destroyFromRecycleBin(deletionId: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/recycle-bin/${deletionId}`);
    return response.data;
  }

  // Users
  async getUsers(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<User>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/users', { params });
    return response.data;
  }
}
