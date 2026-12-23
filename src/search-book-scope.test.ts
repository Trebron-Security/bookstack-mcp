import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BookStackClient, resolveBookScope } from './bookstack-client.js';

interface Item {
  type: string;
  id: number;
  name: string;
  slug: string;
  book_id?: number;
  // Fields BookStack adds to each result, which these stand-ins leave out unless a test sets them.
  updated_at?: string;
  url?: string;
  tags?: { name: string; value: string }[];
  book?: { id: number; name: string; slug: string };
  preview_html?: { name: string; content: string };
}

/** `n` search results in rank order; `bookOf(rank)` places each one in a book. */
function ranked(n: number, bookOf: (rank: number) => number, typeOf: (rank: number) => string = () => 'page'): Item[] {
  return Array.from({ length: n }, (_, rank) => {
    const type = typeOf(rank);
    const item: Item = { type, id: rank + 1, name: `Result ${rank}`, slug: `result-${rank}` };
    if (type === 'page' || type === 'chapter') item.book_id = bookOf(rank);
    return item;
  });
}

/** The results BookStack before v25.11 pages: [offset, offset + count) of each type, in rank order. */
function perTypeWindow(items: Item[], offset: number, count: number): number[] {
  const rankInType = new Map<string, number>();
  return items.filter((item) => {
    const rank = rankInType.get(item.type) ?? 0;
    rankInType.set(item.type, rank + 1);
    return rank >= offset && rank < offset + count;
  }).map(item => item.id);
}

/**
 * A BookStack /api/search stand-in that applies BookStack's request validation
 * (query required; count an integer 1-100; page an integer >= 1, else HTTP 422)
 * and its paging, so a request BookStack would refuse fails here too.
 *
 * By default it pages one ranked list across all types, as BookStack v25.11 and later do.
 * With perType it pages as earlier versions do: one query per content type, each paged
 * with page/count, merged and sorted by score, so a page can hold up to count of each type.
 *
 * GET /api/search/book/{id} answers 404, as before v26.09, unless bookSearch is set. Then it
 * searches as BookStack v26.09's book search does: only that book's pages and chapters (a
 * {type:...} term narrows them), validated and paged like /api/search, with an exact total.
 * bookSearchStatus makes it answer with that status instead. Every call to that path is
 * recorded in bookRequests, whichever way it answers.
 *
 * beforeSearch runs before each /api/search request is answered, numbered from 1, so a test
 * can change the ranking between requests.
 */
async function mockSearch(items: Item[], options: {
  ignorePage?: boolean;
  perType?: boolean;
  bookSearch?: boolean;
  bookSearchStatus?: number;
  beforeSearch?: (request: number) => void;
} = {}) {
  const requests: URLSearchParams[] = [];
  const bookRequests: { book: number; params: URLSearchParams }[] = [];
  const refused: string[] = [];
  const bookLookups: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://bookstack.test');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname.startsWith('/api/books')) bookLookups.push(url.pathname);
    if (url.pathname === '/api/books') {
      res.end(JSON.stringify({ data: [{ id: 5, slug: 'five' }, { id: 1, slug: 'one' }], total: 2 }));
      return;
    }
    const bookRoute = /^\/api\/search\/book\/(\d+)$/.exec(url.pathname);
    if (bookRoute) bookRequests.push({ book: Number(bookRoute[1]), params: url.searchParams });
    if (bookRoute && options.bookSearchStatus) {
      res.writeHead(options.bookSearchStatus).end(JSON.stringify({ error: { message: 'Server error' } }));
      return;
    }
    if (!(url.pathname === '/api/search' || (bookRoute && options.bookSearch))) {
      res.writeHead(404).end('{}');
      return;
    }
    const params = url.searchParams;
    if (!bookRoute) {
      requests.push(params);
      options.beforeSearch?.(requests.length);
    }
    const query = params.get('query') ?? '';
    const count = params.get('count');
    const page = params.get('page');
    const problems = [
      !query.trim() && 'query',
      count !== null && (!/^\d+$/.test(count) || +count < 1 || +count > 100) && `count=${count}`,
      page !== null && (!/^\d+$/.test(page) || +page < 1) && `page=${page}`,
      // Not refused by BookStack, but ignored: paging through it silently repeats page 1.
      params.has('offset') && 'offset',
    ].filter(Boolean) as string[];
    if (problems.length) {
      refused.push(problems.join(', '));
      res.writeHead(422).end(JSON.stringify({ error: { message: 'The given data was invalid.' } }));
      return;
    }
    const types = /\{type:([^}]*)\}/.exec(query)?.[1].split('|');
    const size = count ? +count : 20;
    const from = ((options.ignorePage || !page ? 1 : +page) - 1) * size;
    if (bookRoute) {
      const inBook = ['page', 'chapter'].filter(type => !types || types.includes(type));
      const found = items.filter(item => item.book_id === Number(bookRoute[1]) && inBook.includes(item.type));
      res.end(JSON.stringify({ data: found.slice(from, from + size), total: found.length }));
      return;
    }
    const matching = types ? items.filter(item => types.includes(item.type)) : items;
    if (options.perType) {
      const searched = types ?? ['bookshelf', 'book', 'chapter', 'page'];
      const merged = searched.flatMap(type => matching.filter(item => item.type === type).slice(from, from + size));
      // An item's id is its rank + 1, standing in for BookStack's score.
      merged.sort((a, b) => a.id - b.id);
      res.end(JSON.stringify({ data: merged, total: matching.length }));
      return;
    }
    res.end(JSON.stringify({ data: matching.slice(from, from + size), total: matching.length }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  const client = new BookStackClient({ baseUrl, tokenId: 't', tokenSecret: 't', privateSlugCache: true });
  const pages = (since = 0) => requests.slice(since).map(p => ({ count: p.get('count'), page: p.get('page') ?? '1' }));
  return { server, client, requests, bookRequests, refused, pages, baseUrl, bookLookups };
}

const close = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
const ids = (out: any) => out.results.map((r: any) => r.id);

test('a book filter reads BookStack search 100 results at a time and stops once the window is filled', async () => {
  // Book 5 holds every tenth result: ranks 0, 10, 20, ...
  const { server, client, requests, refused, pages } = await mockSearch(ranked(600, rank => rank % 10 === 0 ? 5 : 1));
  try {
    const out = await client.searchPages('vpn', { bookId: 5, count: 15 });
    assert.deepEqual(ids(out), Array.from({ length: 15 }, (_, i) => i * 10 + 1));
    assert.ok(out.results.every((r: any) => r.book_id === 5));
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 200 });
    // BookStack's total counts matches across the wiki, and the scan stopped before the
    // end, so the number of matches in the book is not known and no total is given.
    assert.equal('total' in out, false);
    assert.equal(out.returned, 15);
    assert.equal(out.next_offset, 15);
    assert.deepEqual(pages(), [{ count: '100', page: '1' }, { count: '100', page: '2' }]);
    assert.ok(requests.every(p => p.get('query') === '{type:page} vpn'));
    assert.match(out.results[0].url, /\/books\/five\/page\/result-0$/);
    // The book filter comes ahead of the results in the JSON.
    assert.ok(Object.keys(out).indexOf('book_filter') < Object.keys(out).indexOf('results'));

    // offset counts results within the book, not wiki-wide ones.
    const since = requests.length;
    const later = await client.searchPages('vpn', { bookId: 5, count: 5, offset: 10 });
    assert.deepEqual(ids(later), [101, 111, 121, 131, 141]);
    assert.equal(later.next_offset, 15);
    assert.deepEqual(pages(since), [{ count: '100', page: '1' }, { count: '100', page: '2' }]);
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('a book filter reports when it stopped at the scan limit, and not when the results ran out', async () => {
  // Book 5 holds only results ranked 520 and 600, below the 500-result scan.
  const deep = await mockSearch(ranked(700, rank => rank === 520 || rank === 600 ? 5 : 1));
  try {
    const out = await deep.client.searchPages('vpn', { bookId: 5 });
    assert.deepEqual(out.results, []);
    assert.equal(out.book_filter.scanned, 500);
    assert.equal(out.book_filter.truncated, true);
    assert.match(out.book_filter.note, /only 500 of its highest-ranked matches across the wiki/);
    assert.match(out.book_filter.note, /before v26\.09/);
    // Paging on would check the same 500 results, so there is no next offset.
    assert.equal(out.next_offset, null);
    assert.equal('total' in out, false);
    assert.deepEqual(deep.pages(), ['1', '2', '3', '4', '5'].map(page => ({ count: '100', page })));
    assert.deepEqual(deep.refused, []);
    // The book search route was tried first; its 404 is what sent the search to the scan.
    assert.deepEqual(deep.bookRequests.map(r => r.book), [5]);
  } finally {
    await close(deep.server);
  }

  const shallow = await mockSearch(ranked(150, rank => rank === 3 || rank === 149 ? 5 : 1));
  try {
    const out = await shallow.client.searchPages('vpn', { bookId: 5 });
    assert.deepEqual(ids(out), [4, 150]);
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 150 });
    // Every wiki-wide match was checked, so the count in the book is known.
    assert.equal(out.total, 2);
    assert.equal(out.next_offset, null);
    assert.equal(shallow.requests.length, 2);
    const first = await shallow.client.searchPages('vpn', { bookId: 5, count: 1 });
    assert.deepEqual([ids(first), first.total, first.returned, first.next_offset], [[4], undefined, 1, 1]);
    const second = await shallow.client.searchPages('vpn', { bookId: 5, count: 1, offset: 1 });
    assert.deepEqual([ids(second), second.total, second.next_offset], [[150], 2, null]);
    assert.deepEqual(shallow.refused, []);
  } finally {
    await close(shallow.server);
  }

  // A server that ignores `page` keeps answering with results already seen; the scan still ends.
  const stuck = await mockSearch(ranked(600, () => 1), { ignorePage: true });
  try {
    const out = await stuck.client.searchPages('vpn', { bookId: 5 });
    assert.equal(stuck.requests.length, 5);
    assert.equal(out.book_filter.scanned, 100);
    assert.equal(out.book_filter.truncated, true);
  } finally {
    await close(stuck.server);
  }
});

test('on BookStack v26.09+ a book filter uses the book search, so matches past the scan limit are found', async () => {
  // As in the test above, book 5 holds only results ranked 520 and 600 of the whole wiki.
  const deep = await mockSearch(ranked(700, rank => rank === 520 || rank === 600 ? 5 : 1), { bookSearch: true });
  try {
    const out = await deep.client.searchPages('vpn', { bookId: 5 });
    assert.deepEqual(ids(out), [521, 601]);
    assert.deepEqual(out.book_filter, { book_id: 5 });
    assert.ok(Object.keys(out).indexOf('book_filter') < Object.keys(out).indexOf('results'));
    assert.match(out.results[0].url, /\/books\/five\/page\/result-520$/);
    // One request to the book search; the wiki-wide search is never read.
    assert.equal(deep.requests.length, 0);
    assert.equal(deep.bookRequests.length, 1);
    const [sent] = deep.bookRequests;
    assert.equal(sent.book, 5);
    assert.equal(sent.params.get('query'), '{type:page} vpn');
    assert.equal(sent.params.get('count'), '20');
    assert.equal(sent.params.has('page'), false);
    assert.equal(sent.params.has('offset'), false);

    // A book with no matches is an empty result, not a reason to scan.
    const none = await deep.client.searchContent('vpn {book_id:7}');
    assert.deepEqual(none.results, []);
    assert.deepEqual(none.book_filter, { book_id: 7 });
    assert.equal(deep.requests.length, 0);
    assert.deepEqual(deep.refused, []);
  } finally {
    await close(deep.server);
  }

  // Book 5 holds every tenth of 1,200 results, a third of them chapters: 120 in the book.
  const items = ranked(1200, rank => rank % 10 === 0 ? 5 : 1, rank => rank % 30 === 0 ? 'chapter' : 'page');
  const wide = await mockSearch(items, { bookSearch: true });
  const inBook = items.filter(item => item.book_id === 5);
  try {
    // offset and count count results within the book, read 100 at a time from BookStack.
    const window = await wide.client.searchContent('vpn', { bookId: 5, count: 150, offset: 30 });
    assert.deepEqual(ids(window), inBook.slice(30).map(item => item.id));
    assert.ok(window.results.some((r: any) => r.type === 'chapter'), 'chapters are searched too');
    assert.deepEqual(wide.bookRequests.map(r => [r.params.get('query'), r.params.get('count'), r.params.get('page') ?? '1']),
      [['{type:page|chapter} vpn', '100', '1'], ['{type:page|chapter} vpn', '100', '2']]);

    // A one-page window is one request, and a {type:...} term narrows the book search.
    const since = wide.bookRequests.length;
    const chapters = await wide.client.searchContent('{type:chapter} vpn', { bookId: 5, count: 10, offset: 10 });
    assert.deepEqual(ids(chapters), inBook.filter(item => item.type === 'chapter').slice(10, 20).map(item => item.id));
    assert.deepEqual(wide.bookRequests.slice(since).map(r => r.params.get('page')), ['2']);
    assert.equal(wide.requests.length, 0);
    assert.deepEqual(wide.refused, []);
  } finally {
    await close(wide.server);
  }

  // Only a 404, a route that does not exist, falls back to the scan. Any other failure is
  // reported, rather than answered from a partial wiki-wide scan.
  const failing = await mockSearch(items, { bookSearchStatus: 500 });
  try {
    await assert.rejects(failing.client.searchPages('vpn', { bookId: 5 }), /HTTP 500/);
    assert.equal(failing.bookRequests.length, 1);
    assert.equal(failing.requests.length, 0);
  } finally {
    await close(failing.server);
  }
});

test('a book filter gives a total only when it checked as many results as BookStack counts', async () => {
  // Book 5 holds results ranked 3, 100 and 120. After page 1 is read, the result ranked 100
  // moves up to page 1 and the one ranked 99 down to page 2, so page 2 is short and repeats
  // one result: the scan reaches the end of BookStack's results with 149 of its 150 checked.
  const shifting = ranked(150, rank => [3, 100, 120].includes(rank) ? 5 : 1);
  const shifted = await mockSearch(shifting, {
    beforeSearch: (request) => {
      if (request === 2) [shifting[99], shifting[100]] = [shifting[100], shifting[99]];
    },
  });
  try {
    const out = await shifted.client.searchPages('vpn', { bookId: 5 });
    assert.deepEqual(shifted.pages(), [{ count: '100', page: '1' }, { count: '100', page: '2' }]);
    assert.deepEqual(ids(out), [4, 121]);
    // A match was never checked, so the number in the book is not known. Nothing follows the
    // results checked, and the scan limit was not reached.
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 149 });
    assert.equal('total' in out, false);
    assert.equal(out.returned, 2);
    assert.equal(out.next_offset, null);
    assert.deepEqual(shifted.refused, []);
  } finally {
    await close(shifted.server);
  }

  // BookStack counts 700 matches. Book 5 holds every 50th, and the window of 10 is filled by
  // the 500th result checked: more may follow, but the next window finds the scan limit.
  const deep = await mockSearch(ranked(700, rank => rank % 50 === 0 ? 5 : 1));
  try {
    const first = await deep.client.searchPages('vpn', { bookId: 5, count: 10 });
    assert.equal(ids(first).length, 10);
    assert.deepEqual(first.book_filter, { book_id: 5, scanned: 500 });
    assert.equal('total' in first, false);
    assert.equal(first.next_offset, 10);
    const next = await deep.client.searchPages('vpn', { bookId: 5, count: 10, offset: first.next_offset });
    assert.deepEqual(ids(next), []);
    assert.equal(next.book_filter.scanned, 500);
    assert.equal(next.book_filter.truncated, true);
    assert.equal('total' in next, false);
    assert.equal(next.next_offset, null);
    assert.deepEqual(deep.refused, []);
  } finally {
    await close(deep.server);
  }
});

test('search_content applies a {book_id:N} query term as a book filter instead of sending it', async () => {
  // Every fourth result is a book, which has no book_id and can never match.
  const items = ranked(300, rank => rank % 3 === 0 ? 5 : 1, rank => rank % 4 === 0 ? 'book' : rank % 4 === 1 ? 'chapter' : 'page');
  const { server, client, requests, refused } = await mockSearch(items);
  try {
    const out = await client.searchContent('{book_id:5} vpn  "{book_id:9}  exact" [env=prod]', { count: 3 });
    assert.equal(requests.length, 1);
    // Only pages and chapters belong to a book, so the scan is not spent on books and shelves.
    assert.equal(requests[0].get('query'), '{type:page|chapter} vpn "{book_id:9}  exact" [env=prod]');
    assert.equal(out.search_query, 'vpn "{book_id:9}  exact" [env=prod]');
    assert.equal(out.book_filter.book_id, 5);
    assert.deepEqual(out.results.map((r: any) => [r.type, r.book_id]), [['page', 5], ['page', 5], ['chapter', 5]]);

    // The parameter and the term may name the same book; the caller's own {type:} is kept.
    requests.length = 0;
    const same = await client.searchContent('vpn {type:page} {book_id:5}', { bookId: 5, count: 1 });
    assert.equal(requests[0].get('query'), 'vpn {type:page}');
    assert.equal(same.book_filter.book_id, 5);

    // A type option narrows the book filter.
    requests.length = 0;
    await client.searchContent('{book_id:5}', { type: 'chapter', count: 1 });
    assert.equal(requests[0].get('query'), '{type:chapter}');

    // Without a book filter, the query goes to BookStack as written.
    requests.length = 0;
    const plain = await client.searchContent('vpn  [env=prod]', { type: 'page' });
    assert.equal(requests[0].get('query'), '{type:page} vpn  [env=prod]');
    assert.equal(plain.search_query, 'vpn  [env=prod]');
    assert.equal('book_filter' in plain, false);
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('book filters that cannot be applied are refused before BookStack is called', async () => {
  const { server, client, requests } = await mockSearch(ranked(10, () => 5));
  try {
    const refusals: [() => Promise<unknown>, RegExp][] = [
      [() => client.searchContent('vpn {book_id:7}', { bookId: 5 }), /different books \(5, 7\)/],
      [() => client.searchPages('{book_id:5} vpn {book_id:6}'), /different books \(5, 6\)/],
      [() => client.searchPages('vpn -{book_id:5}'), /would exclude a book/],
      [() => client.searchPages('vpn {!book_id:5}'), /would exclude a book/],
      [() => client.searchContent('vpn {book_id:abc}'), /needs one numeric book ID/],
      [() => client.searchContent('vpn {book_id:0}'), /needs one numeric book ID/],
      [() => client.searchContent('vpn {book_id:5|6}'), /needs one numeric book ID/],
      [() => client.searchContent('vpn', { type: 'book', bookId: 5 }), /cannot be combined with book_id/],
      [() => client.searchContent('vpn {book_id:5}', { type: 'bookshelf' }), /cannot be combined with book_id/],
      // BookStack answers an empty query with HTTP 422.
      [() => client.searchContent('   '), /search query is empty/],
    ];
    for (const [call, message] of refusals) {
      await assert.rejects(call(), message);
    }
    assert.equal(requests.length, 0);

    // A term with spaces inside the braces still names the book.
    assert.deepEqual(resolveBookScope('{ book_id : 12 } vpn'), { query: 'vpn', bookId: 12, typeTerm: false });
    // An escaped quote does not end a phrase. As in BookStack's own parsing, a backslash
    // before a line feed leaves the phrase unclosed, so a term after it is a filter. The
    // line feed is kept, so the rest is not read as the phrase "a\ ".
    assert.deepEqual(resolveBookScope('"a \\" {book_id:5}" {book_id:6}'), { query: '"a \\" {book_id:5}"', bookId: 6, typeTerm: false });
    assert.deepEqual(resolveBookScope('"a\\\n{book_id:5}"'), { query: '"a\\\n "', bookId: 5, typeTerm: false });
    // Text that is not a complete filter term is left alone.
    assert.deepEqual(resolveBookScope('vpn {book_id:5'), { query: 'vpn {book_id:5', bookId: undefined, typeTerm: false });
  } finally {
    await close(server);
  }
});

test('with a book filter, a {type:...} term naming only books or shelves is refused and a mixed one is narrowed', async () => {
  const { server, client, requests, refused } = await mockSearch(ranked(10, () => 5));
  try {
    const refusals: [() => Promise<unknown>, RegExp][] = [
      [() => client.searchContent('vpn {type:book}', { bookId: 5 }), /Search term \{type:book\} cannot be combined with book_id: only pages and chapters/],
      [() => client.searchContent('{book_id:5} vpn {type:bookshelf|book}'), /Search term \{type:bookshelf\|book\} cannot be combined with book_id/],
      [() => client.searchPages('vpn {type:book}', { bookId: 5 }), /\{type:book\} cannot be combined with book_id/],
      // BookStack searches the types a -{type:...} term names; it cannot exclude them.
      [() => client.searchPages('vpn -{type:bookshelf}', { bookId: 5 }), /Search term -\{type:bookshelf\} .*does not exclude types/],
      // BookStack skips names that are not content types, so this searches books only.
      [() => client.searchContent('vpn {type:book|pages}', { bookId: 5 }), /cannot be combined with book_id/],
      // BookStack applies the last {type:...} term, which comes after the type option's.
      [() => client.searchContent('vpn {type:page} {type:book}', { type: 'page', bookId: 5 }), /\{type:book\} cannot be combined/],
    ];
    for (const [call, message] of refusals) {
      await assert.rejects(call(), message);
    }
    assert.equal(requests.length, 0);

    // Books and shelves are dropped from a term that also names pages or chapters, so they
    // do not use up the scan, and the response shows the query as sent.
    const out = await client.searchContent('vpn {type:page|book}', { bookId: 5, count: 1 });
    assert.equal(requests[0].get('query'), 'vpn {type:page}');
    assert.equal(out.search_query, 'vpn {type:page}');
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 10 });
    assert.deepEqual(resolveBookScope('{type:bookshelf|chapter|book|page} {book_id:5}  vpn'), { query: '{type:chapter|page} vpn', bookId: 5, typeTerm: true });
    // With no book term to take out, the rest of the query is kept as written.
    assert.deepEqual(resolveBookScope('vpn  -{type:book|chapter}', 5), { query: 'vpn  -{type:chapter}', bookId: 5, typeTerm: true });
    assert.deepEqual(refused, []);

    // Left alone: terms BookStack does not apply as types, a term without a book filter,
    // and a term that names no book or shelf.
    for (const [query, typeTerm] of [
      ['"{type:book}" [{type:book}] vpn', false],
      ['{Type:book} { type:book} {type :book} vpn', false],
      ['{type:book} {type:page} vpn', true],
      ['{type:page|chapter} vpn', true],
      ['{type:} {type:pages} vpn', true],
      // A filter is named by the text before its first `:`, so this is a type term too.
      ['vpn {type}', true],
    ] as const) {
      assert.deepEqual(resolveBookScope(query, 5), { query, bookId: 5, typeTerm });
    }
    assert.deepEqual(resolveBookScope('vpn {type:book|page}'), { query: 'vpn {type:book|page}', bookId: undefined, typeTerm: true });
  } finally {
    await close(server);
  }
});

test('with a book filter, search_content keeps to pages and chapters unless BookStack applies a {type:...} term in the query', async () => {
  const { server, client, requests, refused } = await mockSearch(ranked(10, () => 5));
  try {
    // BookStack reads none of these as a type term, so it would search books and shelves too.
    for (const query of ['vpn {Type:page}', 'vpn { type:page}', 'vpn "a {type:book}"', 'vpn [{type:x}]']) {
      requests.length = 0;
      await client.searchContent(query, { bookId: 5, count: 1 });
      assert.equal(requests[0].get('query'), `{type:page|chapter} ${query}`, query);
      assert.equal(resolveBookScope(query, 5).typeTerm, false, query);
    }
    // A term BookStack applies chooses the types itself.
    requests.length = 0;
    await client.searchContent('vpn {type:page}', { bookId: 5, count: 1 });
    assert.equal(requests[0].get('query'), 'vpn {type:page}');
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('a query is read as BookStack reads it: phrases, then tags, then filters, none across a line feed', async () => {
  const { server, client, requests, refused } = await mockSearch(ranked(10, () => 5));
  const unchanged = (query: string, bookId?: number) =>
    assert.deepEqual(resolveBookScope(query, bookId), { query, bookId, typeTerm: false }, JSON.stringify(query));
  try {
    // A tag or filter ends at the first closing character and cannot span a line feed, so
    // this tag is plain text and the filter in it applies, while these are not filters.
    assert.deepEqual(resolveBookScope('[a\n{book_id:5}]'), { query: '[a\n ]', bookId: 5, typeTerm: false });
    unchanged('vpn {type:book\n}', 5);
    unchanged('vpn {book_id:5\n}');
    // Only a line feed stops a backslash escaping: this phrase is closed.
    unchanged('"a\\\r{book_id:5}"');
    // A `{` inside a filter is part of it: this is one filter, named `a {type`, which
    // BookStack ignores.
    unchanged('{a {type:book} vpn', 5);
    unchanged('{x {book_id:5}');
    // Phrases are read before tags, so a quote in a tag opens a phrase that takes in the rest.
    unchanged('[a "b] {book_id:5}"');
    // A phrase or tag inside braces is taken out before filters are read, and stays in the query.
    assert.deepEqual(resolveBookScope('{book_id:[x]5} vpn'), { query: '[x] vpn', bookId: 5, typeTerm: false });
    assert.deepEqual(resolveBookScope('{type:"a"book|page}', 5), { query: '{type:"a"page}', bookId: 5, typeTerm: true });
    // A `-` that comes before a filter once a phrase is taken out excludes it.
    assert.throws(() => resolveBookScope('--"a"{book_id:5}'), /Search term -\{book_id:5\} would exclude a book/);

    await client.searchContent('{a {type:book} vpn', { bookId: 5, count: 1 });
    assert.equal(requests[0].get('query'), '{type:page|chapter} {a {type:book} vpn');
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('search counts and offsets map onto BookStack pages of at most 100', async () => {
  const { server, client, requests, refused, pages } = await mockSearch(ranked(1200, () => 1));
  const window = async (options: { count?: number; offset?: number }) => {
    const since = requests.length;
    const out = await client.searchContent('vpn', options);
    return { out, pages: pages(since) };
  };
  const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i + 1);
  try {
    // Default: one request for BookStack's default of 20.
    let { out, pages: sent } = await window({});
    assert.deepEqual(ids(out), range(0, 20));
    assert.deepEqual(sent, [{ count: '20', page: '1' }]);
    // total is BookStack's count of all matches, not the number returned.
    assert.deepEqual([out.total, out.returned, out.next_offset], [1200, 20, 20]);

    // An offset on a page boundary is one request for that page.
    ({ out, pages: sent } = await window({ count: 10, offset: 20 }));
    assert.deepEqual(ids(out), range(20, 10));
    assert.deepEqual(sent, [{ count: '10', page: '3' }]);

    // Other offsets read the 100-result pages that cover the window.
    ({ out, pages: sent } = await window({ count: 10, offset: 15 }));
    assert.deepEqual(ids(out), range(15, 10));
    assert.deepEqual(sent, [{ count: '100', page: '1' }]);
    ({ out, pages: sent } = await window({ count: 10, offset: 95 }));
    assert.deepEqual(ids(out), range(95, 10));
    assert.deepEqual(sent, [{ count: '100', page: '1' }, { count: '100', page: '2' }]);
    assert.deepEqual([out.total, out.returned, out.next_offset], [1200, 10, 105]);

    // More than 100 results are read as several pages instead of being refused.
    ({ out, pages: sent } = await window({ count: 250 }));
    assert.deepEqual(ids(out), range(0, 250));
    assert.deepEqual(sent, ['1', '2', '3'].map(page => ({ count: '100', page })));

    // The client caps a direct call at 500 results.
    ({ out, pages: sent } = await window({ count: 5000 }));
    assert.equal(out.results.length, 500);
    assert.equal(sent.length, 5);

    // Reading stops at the end of the results, which BookStack's total shows.
    ({ out, pages: sent } = await window({ count: 100, offset: 1150 }));
    assert.deepEqual(ids(out), range(1150, 50));
    assert.deepEqual(sent, [{ count: '100', page: '12' }]);
    assert.deepEqual([out.total, out.returned, out.next_offset], [1200, 50, null]);
    ({ out } = await window({ count: 100, offset: 1100 }));
    assert.deepEqual([out.returned, out.next_offset], [100, null]);
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('a search across types on BookStack before v25.11 returns every result once, page by page', async () => {
  // 30 pages outrank 5 chapters. BookStack before v25.11 pages each type separately, so
  // its first page of 20 holds 20 pages and all 5 chapters.
  const items = ranked(35, () => 1, rank => rank < 30 ? 'page' : 'chapter');
  const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i + 1);
  for (const perType of [true, false]) {
    const { server, client, refused, pages } = await mockSearch(items, { perType });
    try {
      const calls: any[] = [];
      for (const offset of [0, 20, 40]) calls.push(await client.searchContent('vpn', { count: 20, offset }));
      // Paging by count reaches every result exactly once, the chapters included.
      assert.deepEqual(calls.flatMap(ids).sort((a: number, b: number) => a - b), range(0, 35), `perType ${perType}`);
      assert.deepEqual(pages(), ['1', '2', '3'].map(page => ({ count: '20', page })));
      // BookStack's total counts every match, and next_offset continues by count either way.
      assert.deepEqual(calls.map(out => [out.total, out.next_offset]), [[35, 20], [35, null], [35, null]], `perType ${perType}`);
      assert.deepEqual(calls.map(out => out.returned), calls.map(out => out.results.length));
      if (perType) {
        assert.deepEqual(ids(calls[0]), [...range(0, 20), ...range(30, 5)]);
        // Advancing offset by the 25 returned would skip pages, so the response says how to go on.
        assert.match(calls[0].note, /up to 20 results of each type are returned\. To continue, use offset 20\./);
        assert.ok(Object.keys(calls[0]).indexOf('note') < Object.keys(calls[0]).indexOf('results'));
        assert.deepEqual(ids(calls[1]), range(20, 10));
      } else {
        assert.deepEqual(ids(calls[0]), range(0, 20));
        assert.deepEqual(ids(calls[1]), range(20, 15));
        assert.equal('note' in calls[0], false);
      }
      assert.ok(calls.slice(1).every(out => !('note' in out)));
      assert.deepEqual(ids(calls[2]), []);
      assert.deepEqual(refused, []);
    } finally {
      await close(server);
    }
  }

  // 15 pages and 10 chapters: the first page of 20 holds all 25. BookStack's total of 25 is
  // more than the count, but no type filled its 20, so nothing follows.
  const { server, client } = await mockSearch(ranked(25, () => 1, rank => rank < 15 ? 'page' : 'chapter'), { perType: true });
  try {
    const out = await client.searchContent('vpn', { count: 20 });
    assert.deepEqual([out.total, out.returned, out.next_offset], [25, 25, null]);
    assert.match(out.note, /up to 20 results of each type are returned\.$/);
  } finally {
    await close(server);
  }
});

test('following next_offset ends without an empty window, however BookStack pages types', async () => {
  // 45 pages outrank 25 chapters. Before v25.11 BookStack's total of 70 adds up both types,
  // but by offset 40 only 5 pages are left, a window no type fills, so nothing follows it.
  const items = ranked(70, () => 1, rank => rank < 45 ? 'page' : 'chapter');
  for (const perType of [true, false]) {
    const { server, client, refused } = await mockSearch(items, { perType });
    try {
      const calls: any[] = [];
      for (let offset: number | null = 0; offset !== null; offset = calls[calls.length - 1].next_offset) {
        calls.push(await client.searchContent('vpn', { count: 20, offset }));
      }
      assert.deepEqual(calls.flatMap(ids).sort((a: number, b: number) => a - b),
        Array.from({ length: 70 }, (_, i) => i + 1), `perType ${perType}`);
      assert.deepEqual(calls.map(out => out.next_offset), perType ? [20, 40, null] : [20, 40, 60, null]);
      assert.deepEqual(calls.map(out => out.returned), perType ? [40, 25, 5] : [20, 20, 20, 10]);
      assert.deepEqual(refused, []);
    } finally {
      await close(server);
    }
  }

  // A window read from several BookStack pages can come back short when the ranking shifts
  // between those requests: a result moved from page 1 to page 2 is sent twice and kept once.
  // BookStack still has results after the last page read, so the search goes on.
  const shifting = ranked(300, () => 1);
  const { server, client, pages } = await mockSearch(shifting, {
    beforeSearch: (request) => {
      if (request === 2) [shifting[99], shifting[100]] = [shifting[100], shifting[99]];
    },
  });
  try {
    const out = await client.searchContent('vpn', { count: 150, offset: 50 });
    assert.deepEqual(pages(), [{ count: '100', page: '1' }, { count: '100', page: '2' }]);
    assert.deepEqual([out.total, out.returned, out.next_offset], [300, 149, 200]);
  } finally {
    await close(server);
  }
});

test('search results carry BookStack\'s url and a short plain-text preview instead of preview_html', async () => {
  const wiki = 'https://wiki.example.com';
  const items = ranked(3, () => 5);
  // BookStack's preview_html.content is the item's text escaped as HTML, with <strong>
  // around each matched term; its name repeats the item's name the same way.
  items[0] = {
    ...items[0],
    url: `${wiki}/books/vpn-guides/page/result-0`,
    tags: [{ name: 'env', value: 'prod' }],
    book: { id: 5, name: 'VPN guides', slug: 'vpn-guides' },
    preview_html: {
      name: 'Result 0',
      content: '...the <strong>VPN</strong> client &amp; its &lt;config&gt;\n\n  file, &quot;as is&quot;; ' +
        'it&#039;s net<strong>work</strong>-wide &#8212; &#x2713; &amp;lt;b&amp;gt;...',
    },
  };
  // BookStack's preview of a long page whose only match is in its last sentence: with little
  // text after the match, BookStack pads the preview before it, so the match ends it.
  const steps = Array.from({ length: 26 }, (_, i) => `step${171 + i}`).join(' ');
  items[1] = {
    ...items[1],
    url: `${wiki}/books/vpn-guides/page/result-1`,
    preview_html: {
      name: 'Result 1',
      content: `...0 ${steps}. Then connect with the <strong>VPN</strong> client and test it.`,
    },
  };
  // items[2] carries neither, as BookStack before v21.12 sends results.
  const { server, client, bookLookups, baseUrl, refused } = await mockSearch(items);
  try {
    const two = await client.searchContent('vpn', { count: 2 });
    // BookStack's url is used as given, so no book slug is looked up.
    assert.deepEqual(two.results.map((r: any) => r.url), [items[0].url, items[1].url]);
    assert.deepEqual(bookLookups, []);

    const out = await client.searchContent('vpn');
    const [first, second, third] = out.results;
    assert.equal(first.content_preview,
      '...the VPN client & its <config> file, "as is"; it\'s network-wide \u2014 \u2713 &lt;b&gt;...');
    assert.ok(out.results.every((r: any) => !('preview_html' in r)));
    assert.deepEqual(first.tags, [{ name: 'env', value: 'prod' }]);
    assert.deepEqual(first.book, { id: 5, name: 'VPN guides', slug: 'vpn-guides' });
    // A long preview is cut at a word to about 200 characters, and says so, keeping the
    // matched term and the text after it.
    assert.equal(second.content_preview,
      `...${steps.slice(steps.indexOf('step178'))}. Then connect with the VPN client and test it.`);
    assert.ok(second.content_preview.length <= 206);
    // Without BookStack's url, one is built from the book's slug as before.
    assert.equal(third.url, `${baseUrl}/books/five/page/result-2`);
    assert.equal('content_preview' in third, false);
    assert.deepEqual(bookLookups, ['/api/books']);
    assert.deepEqual([out.total, out.returned, out.next_offset], [3, 3, null]);
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('BookStack\'s book search results are shaped and paged like every other search', async () => {
  const wiki = 'https://wiki.example.com';
  // Book 5 holds every third of 90 results: 30 in the book, so BookStack's book total is 30.
  const items = ranked(90, rank => rank % 3 === 0 ? 5 : 1).map((item, rank) => rank === 0 ? {
    ...item,
    url: `${wiki}/books/vpn-guides/page/result-0`,
    tags: [{ name: 'env', value: 'prod' }],
    preview_html: { name: 'Result 0', content: 'Connect the <strong>VPN</strong> client &amp; test it.' },
  } : item);
  const { server, client, requests, bookRequests, bookLookups, baseUrl, refused } = await mockSearch(items, { bookSearch: true });
  try {
    const first = await client.searchPages('vpn', { bookId: 5, count: 12 });
    assert.deepEqual(first.book_filter, { book_id: 5 });
    assert.deepEqual([first.total, first.returned, first.next_offset], [30, 12, 12]);
    // The summary and book filter come ahead of the results.
    const keys = Object.keys(first);
    assert.ok(['total', 'returned', 'next_offset', 'book_filter'].every(key => keys.indexOf(key) < keys.indexOf('results')));
    const [top, next] = first.results;
    assert.equal(top.content_preview, 'Connect the VPN client & test it.');
    assert.equal(top.url, items[0].url);
    assert.deepEqual(top.tags, [{ name: 'env', value: 'prod' }]);
    assert.ok(first.results.every((r: any) => !('preview_html' in r)));
    // Only results without BookStack's url need a book slug, built as before v21.12.
    assert.equal(next.url, `${baseUrl}/books/five/page/result-3`);
    assert.equal('content_preview' in next, false);
    assert.deepEqual(bookLookups, ['/api/books']);

    // Following next_offset reaches every match in the book and ends without an empty window.
    const calls: any[] = [first];
    while (calls[calls.length - 1].next_offset !== null) {
      calls.push(await client.searchPages('vpn', { bookId: 5, count: 12, offset: calls[calls.length - 1].next_offset }));
    }
    assert.deepEqual(calls.map(out => [out.returned, out.next_offset]), [[12, 12], [12, 24], [6, null]]);
    assert.deepEqual(calls.flatMap(ids), items.filter(item => item.book_id === 5).map(item => item.id));
    assert.ok(calls.every(out => out.total === 30));
    assert.equal(bookRequests.length, 3);
    assert.equal(requests.length, 0, 'the wiki-wide search is never read');
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }

  // Before v26.09 the same search is answered from the wiki-wide scan, in the same shape.
  const old = await mockSearch(items);
  try {
    const out = await old.client.searchPages('vpn', { bookId: 5, count: 12 });
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 90 });
    // The scan read every match, so the count in the book is known.
    assert.deepEqual([out.total, out.returned, out.next_offset], [30, 12, 12]);
    assert.equal(out.results[0].content_preview, 'Connect the VPN client & test it.');
    assert.equal(out.results[0].url, items[0].url);
    assert.ok(out.results.every((r: any) => !('preview_html' in r)));
    assert.deepEqual(old.refused, []);
  } finally {
    await close(old.server);
  }
});

test('on BookStack before v25.11, a window over several BookStack pages is taken from each type', async () => {
  // 300 pages and 300 chapters alternate in rank.
  const items = ranked(600, () => 1, rank => rank % 2 ? 'chapter' : 'page');
  const old = await mockSearch(items, { perType: true });
  try {
    // A page of 100 that holds more than 100 shows how BookStack pages: one request.
    let out = await old.client.searchContent('vpn', { count: 10, offset: 105 });
    assert.deepEqual(ids(out), perTypeWindow(items, 105, 10));
    assert.equal(out.results.length, 20);
    assert.match(out.note, /use offset 115\./);
    assert.deepEqual([out.total, out.returned, out.next_offset], [600, 20, 115]);
    assert.deepEqual(old.pages(), [{ count: '100', page: '2' }]);

    let since = old.requests.length;
    out = await old.client.searchContent('vpn', { count: 250 });
    assert.deepEqual(ids(out), perTypeWindow(items, 0, 250));
    assert.equal(out.results.length, 500);
    assert.deepEqual(old.pages(since), ['1', '2', '3'].map(page => ({ count: '100', page })));

    // A search for one type pages the same way on every version.
    since = old.requests.length;
    out = await old.client.searchPages('vpn', { count: 10, offset: 15 });
    assert.deepEqual(ids(out), perTypeWindow(items.filter(item => item.type === 'page'), 15, 10));
    assert.equal('note' in out, false);
    assert.deepEqual(old.pages(since), [{ count: '100', page: '1' }]);
    assert.deepEqual(old.refused, []);
  } finally {
    await close(old.server);
  }

  // 150 of each: BookStack's second page of 100 holds 50 of each type, which looks the same
  // either way, so one request for a single result asks how this BookStack pages.
  const even = ranked(300, () => 1, rank => rank % 2 ? 'chapter' : 'page');
  for (const perType of [true, false]) {
    const { server, client, refused, pages } = await mockSearch(even, { perType });
    try {
      const out = await client.searchContent('vpn', { count: 20, offset: 110 });
      assert.deepEqual(pages(), [{ count: '100', page: '2' }, { count: '1', page: '1' }]);
      if (perType) {
        assert.deepEqual(ids(out), perTypeWindow(even, 110, 20));
        assert.equal(out.results.length, 40);
      } else {
        assert.deepEqual(ids(out), Array.from({ length: 20 }, (_, i) => 111 + i));
        assert.equal('note' in out, false);
      }
      assert.deepEqual(refused, []);
    } finally {
      await close(server);
    }
  }
});

test('a book filter checks at most 500 results when BookStack pages each type separately', async () => {
  // 400 pages and 400 chapters alternate in rank, so each BookStack page of 100 holds 200.
  // Book 5 holds ranks 450 and 550; of page 3 (ranks 400-599) only ranks 400-499 fit the limit.
  const items = ranked(800, rank => rank === 450 || rank === 550 ? 5 : 1, rank => rank % 2 ? 'chapter' : 'page');
  const { server, client, requests, refused, pages } = await mockSearch(items, { perType: true });
  try {
    const out = await client.searchContent('vpn', { bookId: 5 });
    assert.equal(requests[0].get('query'), '{type:page|chapter} vpn');
    assert.deepEqual(ids(out), [451]);
    assert.equal(out.book_filter.scanned, 500);
    assert.equal(out.book_filter.truncated, true);
    assert.match(out.book_filter.note, /only 500 of its highest-ranked matches/);
    assert.deepEqual(pages(), ['1', '2', '3'].map(page => ({ count: '100', page })));
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
});

test('a book filter that checked every result BookStack counts is finished when BookStack pages each type separately', async () => {
  // 250 pages and 250 chapters alternate in rank. BookStack before v25.11 counts 500, adding
  // up the types, and its third page of 100 is full with the last 50 of each type.
  const items = ranked(500, rank => rank === 499 ? 5 : 1, rank => rank % 2 ? 'chapter' : 'page');
  const full = await mockSearch(items, { perType: true });
  try {
    const out = await full.client.searchContent('vpn', { bookId: 5 });
    assert.deepEqual(ids(out), [500]);
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 500 });
    assert.deepEqual(full.pages(), ['1', '2', '3'].map(page => ({ count: '100', page })));
    assert.deepEqual(full.refused, []);
  } finally {
    await close(full.server);
  }

  // 100 of each fill BookStack's first page and are every result it counts, so no second
  // page is read.
  const one = await mockSearch(ranked(200, rank => rank === 7 ? 5 : 1, rank => rank % 2 ? 'chapter' : 'page'), { perType: true });
  try {
    const out = await one.client.searchContent('vpn', { bookId: 5 });
    assert.deepEqual(ids(out), [8]);
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 200 });
    assert.deepEqual(one.pages(), [{ count: '100', page: '1' }]);
  } finally {
    await close(one.server);
  }
});

test('an overlong search query is refused before it is read or sent', async () => {
  const { server, client, requests } = await mockSearch(ranked(5, () => 5));
  try {
    const long = 'vpn '.repeat(500) + 'x';
    await assert.rejects(client.searchContent(long), /2001 characters long; the limit is 2000/);
    await assert.rejects(client.searchPages(long, { bookId: 5 }), /the limit is 2000/);
    assert.equal(requests.length, 0);
    await client.searchPages('x'.repeat(2000));
    assert.equal(requests.length, 1);
  } finally {
    await close(server);
  }
});

test('reading book terms out of a query takes time in step with its length', () => {
  // Each of these made a backtracking pattern take seconds at this length.
  const n = 200_000;
  const unchanged = ['['.repeat(n), '{' + ' '.repeat(n), '{book_id:'.repeat(n / 8), '{'.repeat(n) + '}', '"\\'.repeat(n / 2), '"\\"'.repeat(n / 3)];
  const scoped: [string, string][] = [['['.repeat(n) + ' {book_id:5}', '['.repeat(n)], ['{' + ' '.repeat(n) + 'book_id:5}', '']];
  const timed = (query: string) => {
    const started = performance.now();
    const result = resolveBookScope(query);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `${JSON.stringify(query.slice(0, 12))}... took ${Math.round(elapsed)} ms`);
    return result;
  };
  for (const query of unchanged) assert.deepEqual(timed(query), { query, bookId: undefined, typeTerm: false });
  for (const [query, rest] of scoped) assert.deepEqual(timed(query), { query: rest, bookId: 5, typeTerm: false });
});

test('100,000 opening characters with nothing to close them are read in well under a second', () => {
  const n = 100_000;
  const timed = (query: string, bookId?: number) => {
    const started = performance.now();
    const result = resolveBookScope(query, bookId);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `${JSON.stringify(query.slice(0, 12))}... took ${Math.round(elapsed)} ms`);
    return result;
  };
  for (const query of [
    // Nothing closes them, a line feed comes first, or every quote but the first is escaped.
    '{'.repeat(n), '['.repeat(n), '"' + '\\"'.repeat(n - 1) + '\\',
    '{\n'.repeat(n) + '}', '[\n'.repeat(n) + ']',
    // One filter, tag or phrase takes in all the rest, so nothing after its start is a filter.
    '{'.repeat(n) + 'type:book}', '['.repeat(n) + ' "] {book_id:5}"', '"' + '\\"'.repeat(n) + '\\\r{book_id:5}"',
  ]) {
    assert.deepEqual(timed(query, 5), { query, bookId: 5, typeTerm: false });
  }
  assert.deepEqual(timed('{\n'.repeat(n) + '{book_id:5}'), { query: '{\n'.repeat(n), bookId: 5, typeTerm: false });
});

test('search tools take book_id, validate paging and report the book filter over MCP', async () => {
  const { server, requests, baseUrl } = await mockSearch(ranked(300, rank => rank % 2 === 0 ? 5 : 1));
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'search-book-scope', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: baseUrl, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't' },
    stderr: 'pipe'
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as any)[0].text;
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  };
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const schema = (name: string) => tools.find(tool => tool.name === name)!.inputSchema.properties as Record<string, unknown>;
    assert.ok('book_id' in schema('search_content'));
    assert.ok('book_id' in schema('search_pages'));

    const content = await call('search_content', { query: 'vpn', book_id: '5', count: '2' });
    assert.equal(content.isError, false, content.text);
    assert.deepEqual(content.json().book_filter, { book_id: 5, scanned: 100 });
    assert.deepEqual(content.json().results.map((r: any) => r.book_id), [5, 5]);

    const plain = await call('search_pages', { query: 'vpn', count: '3', offset: '3' });
    assert.equal(plain.isError, false, plain.text);
    const { results: _results, ...summary } = plain.json();
    assert.deepEqual(summary, {
      search_query: 'vpn',
      search_url: `${baseUrl}/search?term=vpn`,
      total: 300,
      returned: 3,
      next_offset: 6,
    });

    const pages = await call('search_pages', { query: 'vpn {book_id:5}', count: 1 });
    assert.equal(pages.isError, false, pages.text);
    assert.equal(pages.json().book_filter.book_id, 5);
    assert.equal(pages.json().search_query, 'vpn');

    const conflict = await call('search_pages', { query: 'vpn {book_id:7}', book_id: 5 });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /different books/);

    const sent = requests.length;
    for (const args of [{ count: 0 }, { count: 501 }, { count: 1.5 }, { offset: -1 }, { offset: 2.5 }, { book_id: 0 }, { book_id: 2.5 }, { query: 'x'.repeat(2001) }]) {
      for (const tool of ['search_content', 'search_pages']) {
        const invalid = await call(tool, { query: 'vpn', ...args });
        assert.equal(invalid.isError, true, `${tool} ${JSON.stringify(args).slice(0, 40)}`);
      }
    }
    // Resource ID completion searches too, without a tool schema to cap the value.
    await assert.rejects(client.complete({
      ref: { type: 'ref/resource', uri: 'bookstack://book/{id}' },
      argument: { name: 'id', value: 'x'.repeat(2001) }
    }));
    assert.equal(requests.length, sent, 'invalid searches must not reach BookStack');
  } finally {
    await client.close();
    await close(server);
  }
});
