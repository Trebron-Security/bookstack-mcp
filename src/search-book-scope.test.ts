import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BookStackClient, resolveBookScope } from './bookstack-client.js';

interface Item { type: string; id: number; name: string; slug: string; book_id?: number }

/** `n` search results in rank order; `bookOf(rank)` places each one in a book. */
function ranked(n: number, bookOf: (rank: number) => number, typeOf: (rank: number) => string = () => 'page'): Item[] {
  return Array.from({ length: n }, (_, rank) => {
    const type = typeOf(rank);
    const item: Item = { type, id: rank + 1, name: `Result ${rank}`, slug: `result-${rank}` };
    if (type === 'page' || type === 'chapter') item.book_id = bookOf(rank);
    return item;
  });
}

/**
 * A BookStack /api/search stand-in that applies BookStack's request validation
 * (query required; count an integer 1-100; page an integer >= 1, else HTTP 422)
 * and its paging, so a request BookStack would refuse fails here too.
 */
async function mockSearch(items: Item[], options: { ignorePage?: boolean } = {}) {
  const requests: URLSearchParams[] = [];
  const refused: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://bookstack.test');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/books') {
      res.end(JSON.stringify({ data: [{ id: 5, slug: 'five' }, { id: 1, slug: 'one' }], total: 2 }));
      return;
    }
    if (url.pathname !== '/api/search') {
      res.writeHead(404).end('{}');
      return;
    }
    const params = url.searchParams;
    requests.push(params);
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
    const matching = types ? items.filter(item => types.includes(item.type)) : items;
    const size = count ? +count : 20;
    const from = ((options.ignorePage || !page ? 1 : +page) - 1) * size;
    res.end(JSON.stringify({ data: matching.slice(from, from + size), total: matching.length }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  const client = new BookStackClient({ baseUrl, tokenId: 't', tokenSecret: 't', privateSlugCache: true });
  const pages = (since = 0) => requests.slice(since).map(p => ({ count: p.get('count'), page: p.get('page') ?? '1' }));
  return { server, client, requests, refused, pages, baseUrl };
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
    assert.equal(out.total, 15);
    assert.deepEqual(pages(), [{ count: '100', page: '1' }, { count: '100', page: '2' }]);
    assert.ok(requests.every(p => p.get('query') === '{type:page} vpn'));
    assert.match(out.results[0].url, /\/books\/five\/page\/result-0$/);
    // The book filter comes ahead of the results in the JSON.
    assert.ok(Object.keys(out).indexOf('book_filter') < Object.keys(out).indexOf('results'));

    // offset counts results within the book, not wiki-wide ones.
    const since = requests.length;
    const later = await client.searchPages('vpn', { bookId: 5, count: 5, offset: 10 });
    assert.deepEqual(ids(later), [101, 111, 121, 131, 141]);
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
    assert.match(out.book_filter.note, /top 500 matches across the wiki/);
    assert.deepEqual(deep.pages(), ['1', '2', '3', '4', '5'].map(page => ({ count: '100', page })));
    assert.deepEqual(deep.refused, []);
  } finally {
    await close(deep.server);
  }

  const shallow = await mockSearch(ranked(150, rank => rank === 3 || rank === 149 ? 5 : 1));
  try {
    const out = await shallow.client.searchPages('vpn', { bookId: 5 });
    assert.deepEqual(ids(out), [4, 150]);
    assert.deepEqual(out.book_filter, { book_id: 5, scanned: 150 });
    assert.equal(shallow.requests.length, 2);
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
    assert.deepEqual(resolveBookScope('{ book_id : 12 } vpn'), { query: 'vpn', bookId: 12 });
    // Text that is not a complete filter term is left alone.
    assert.deepEqual(resolveBookScope('vpn {book_id:5'), { query: 'vpn {book_id:5', bookId: undefined });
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
    assert.deepEqual(refused, []);
  } finally {
    await close(server);
  }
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

    const pages = await call('search_pages', { query: 'vpn {book_id:5}', count: 1 });
    assert.equal(pages.isError, false, pages.text);
    assert.equal(pages.json().book_filter.book_id, 5);
    assert.equal(pages.json().search_query, 'vpn');

    const conflict = await call('search_pages', { query: 'vpn {book_id:7}', book_id: 5 });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /different books/);

    const sent = requests.length;
    for (const args of [{ count: 0 }, { count: 501 }, { count: 1.5 }, { offset: -1 }, { offset: 2.5 }, { book_id: 0 }]) {
      for (const tool of ['search_content', 'search_pages']) {
        const invalid = await call(tool, { query: 'vpn', ...args });
        assert.equal(invalid.isError, true, `${tool} ${JSON.stringify(args)}`);
      }
    }
    assert.equal(requests.length, sent, 'invalid paging must not reach BookStack');
  } finally {
    await client.close();
    await close(server);
  }
});
