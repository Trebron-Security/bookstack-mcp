import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BOOKS = [{ id: 2, slug: 'manual' }, { id: 3, slug: 'other' }];

/** A mock BookStack API and an MCP client talking to this server over stdio. */
async function connect(handler: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void) {
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url!, 'http://bookstack.test');
    if (req.method === 'GET' && url.pathname === '/api/books') {
      res.end(JSON.stringify({ data: BOOKS, total: BOOKS.length }));
      return;
    }
    await handler(req, res, url);
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-create-chapter', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
      BOOKSTACK_ENABLE_WRITE: 'true', BOOKSTACK_RETRY_TIMEOUT_MS: '1000'
    },
    stderr: 'pipe'
  }));
  const close = async () => {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  };
  return { client, port, close };
}

const errorText = (result: any) => (result.content as any[]).map(part => part.text).join('\n');

test('create_chapter refuses a duplicate name in the same book unless allow_duplicate is true', async () => {
  // Book 2 has 1,200 chapters, so the name check has to read three listing pages
  // to reach "Network Setup" near the end.
  const chapters: any[] = [];
  for (let i = 1; i <= 1200; i++) {
    const name = i === 1101 ? 'Network Setup' : `Chapter ${i}`;
    chapters.push({ id: i, book_id: 2, name, slug: name.toLowerCase().replace(/ /g, '-'), priority: i });
  }
  chapters.push({ id: 5000, book_id: 3, name: 'Operations', slug: 'operations', priority: 1 });
  for (let i = 1; i <= 250; i++) {
    chapters.push({ id: 6000 + i, book_id: 6, name: i === 230 ? 'Appendix' : `Section ${i}`, slug: `section-${i}`, priority: i });
  }
  // Book 7 holds accented names, one stored composed (NFC) and one decomposed (NFD).
  chapters.push({ id: 7001, book_id: 7, name: 'Caf\u00e9', slug: 'cafe', priority: 1 });
  chapters.push({ id: 7002, book_id: 7, name: 'Re\u0301sume\u0301', slug: 'resume', priority: 2 });
  const listings: URLSearchParams[] = [];
  const posts: any[] = [];

  const { client, port, close } = await connect(async (req, res, url) => {
    if (req.method === 'GET' && url.pathname === '/api/chapters') {
      listings.push(url.searchParams);
      const bookId = Number(url.searchParams.get('filter[book_id]'));
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const count = Number(url.searchParams.get('count') ?? 100);
      if (bookId === 4) {
        res.writeHead(500).end('{}');
        return;
      }
      if (bookId === 5) {
        // A listing that never ends: every page is full and the total is huge.
        const data = Array.from({ length: count }, (_, i) => ({ id: offset + i + 1, book_id: 5, name: `Part ${offset + i + 1}`, slug: 'part' }));
        res.end(JSON.stringify({ data, total: 1_000_000 }));
        return;
      }
      // Book 6 is on an instance with API_MAX_ITEM_COUNT=100: pages are shorter than asked.
      const pageSize = bookId === 6 ? Math.min(count, 100) : count;
      const inBook = chapters.filter(chapter => chapter.book_id === bookId);
      res.end(JSON.stringify({ data: inBook.slice(offset, offset + pageSize), total: inBook.length }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/chapters') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      posts.push(body);
      // A slow create leaves room for a second call to run its check meanwhile.
      await sleep(100);
      const created = { id: 9000 + posts.length, slug: body.name.toLowerCase().replace(/ /g, '-'), priority: 0, ...body };
      chapters.push(created);
      res.end(JSON.stringify(created));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'create_chapter', arguments: args });

  try {
    const tool = (await client.listTools()).tools.find(t => t.name === 'create_chapter');
    assert.equal((tool?.inputSchema.properties as any)?.allow_duplicate?.type, 'boolean');

    // Case and surrounding spaces do not make a different name.
    for (const name of ['Network Setup', '  network SETUP ']) {
      listings.length = 0;
      const refused = await call({ book_id: 2, name });
      assert.equal(refused.isError, true, JSON.stringify(refused));
      const text = errorText(refused);
      assert.match(text, /already has a chapter named "Network Setup"/);
      assert.match(text, /chapter id 1101\b/);
      assert.ok(text.includes(`http://127.0.0.1:${port}/books/manual/chapter/network-setup`), text);
      assert.match(text, /Nothing was created/);
      assert.match(text, /allow_duplicate: true/);
      assert.deepEqual(listings.map(params => [params.get('filter[book_id]'), params.get('count'), params.get('offset')]),
        [['2', '500', '0'], ['2', '500', '500'], ['2', '500', '1000']]);
    }
    const explicitFalse = await call({ book_id: 2, name: 'Network Setup', allow_duplicate: false });
    assert.equal(explicitFalse.isError, true);

    // Pages shorter than the count asked for are not the end of the list while the total says more remain.
    listings.length = 0;
    const shortPages = await call({ book_id: 6, name: 'appendix' });
    assert.equal(shortPages.isError, true, JSON.stringify(shortPages));
    assert.match(errorText(shortPages), /chapter id 6230\b/);
    assert.deepEqual(listings.map(params => params.get('offset')), ['0', '100', '200']);

    // A name that looks the same is the same name, whichever Unicode form either side uses.
    for (const [name, id] of [['Cafe\u0301', 7001], [' CAF\u00c9 ', 7001], ['R\u00e9sum\u00e9', 7002], ['RE\u0301SUME\u0301', 7002]] as const) {
      const refused = await call({ book_id: 7, name });
      assert.equal(refused.isError, true, `${JSON.stringify(name)}: ${JSON.stringify(refused)}`);
      assert.match(errorText(refused), new RegExp(`chapter id ${id}\\b`));
    }
    assert.equal(posts.length, 0, 'a refused create must not reach BookStack');

    // A chapter of that name in another book does not count, and a short page ends the listing.
    listings.length = 0;
    const created = await call({ book_id: 2, name: 'Operations', description: 'Runbooks' });
    assert.notEqual(created.isError, true, JSON.stringify(created));
    const chapter = JSON.parse((created.content as any[])[0].text);
    assert.equal(chapter.id, 9001);
    assert.equal(chapter.url, `http://127.0.0.1:${port}/books/manual/chapter/operations`);
    assert.deepEqual(posts.at(-1), { book_id: 2, name: 'Operations', description: 'Runbooks' });
    assert.equal(listings.length, 3);

    // allow_duplicate skips the check and is never sent to BookStack.
    listings.length = 0;
    const duplicate = await call({ book_id: 2, name: 'Network Setup', allow_duplicate: true });
    assert.notEqual(duplicate.isError, true, JSON.stringify(duplicate));
    assert.equal(listings.length, 0, 'allow_duplicate must not list the book');
    assert.deepEqual(posts.at(-1), { book_id: 2, name: 'Network Setup' });

    // Two parallel creates of one new name: the second sees the first and is refused.
    const postsBefore = posts.length;
    const racing = await Promise.all([call({ book_id: 2, name: 'Release Notes' }), call({ book_id: 2, name: 'release notes' })]);
    assert.equal(racing.filter(result => result.isError === true).length, 1, JSON.stringify(racing));
    assert.equal(posts.length, postsBefore + 1);

    // When the check cannot run, nothing is created and the caller is told so.
    const postsBeforeFailures = posts.length;
    const failed = await call({ book_id: 4, name: 'Anything' });
    assert.equal(failed.isError, true);
    assert.match(errorText(failed), /Could not list book 4's chapters.*HTTP 500.*Nothing was created/);

    listings.length = 0;
    const endless = await call({ book_id: 5, name: 'Missing' });
    assert.equal(endless.isError, true);
    assert.match(errorText(endless), /Book 5 has 1000000 chapters and only the first 10000 were checked.*Nothing was created.*allow_duplicate: true/);
    assert.equal(listings.length, 20);

    const invalid = await call({ book_id: 2, name: 'Other', allow_duplicate: 'yes' });
    assert.equal(invalid.isError, true);
    assert.equal(posts.length, postsBeforeFailures, 'failed checks and invalid input must not create a chapter');
  } finally {
    await close();
  }
});
