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

test('update_chapter refuses a new name another chapter in the book has, unless allow_duplicate is true', async () => {
  const chapters = new Map<number, any>();
  const add = (id: number, book_id: number, name: string) =>
    chapters.set(id, { id, book_id, name, slug: name.toLowerCase().replace(/ /g, '-'), priority: id, description: '' });
  add(1, 2, 'Setup'); add(2, 2, 'Network Setup'); add(3, 2, 'Caf\u00e9');
  // Book 2 already holds two chapters named "Notes", made before any check.
  add(4, 2, 'Notes'); add(5, 2, 'Notes');
  add(10, 3, 'Operations');
  add(20, 4, 'Unlisted');
  add(30, 5, 'Endless');
  const listings: URLSearchParams[] = [];
  const reads: number[] = [];
  const puts: { id: number; body: any }[] = [];
  const posts: any[] = [];

  const { client, port, close } = await connect(async (req, res, url) => {
    const one = url.pathname.match(/^\/api\/chapters\/(\d+)$/);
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
        const data = Array.from({ length: count }, (_, i) => ({ id: 1000 + offset + i, book_id: 5, name: `Part ${offset + i}`, slug: 'part' }));
        res.end(JSON.stringify({ data, total: 1_000_000 }));
        return;
      }
      const inBook = [...chapters.values()].filter(chapter => chapter.book_id === bookId);
      res.end(JSON.stringify({ data: inBook.slice(offset, offset + count), total: inBook.length }));
      return;
    }
    if (req.method === 'GET' && one) {
      reads.push(Number(one[1]));
      const chapter = chapters.get(Number(one[1]));
      if (!chapter) { res.writeHead(404).end(JSON.stringify({ error: { message: 'Chapter not found' } })); return; }
      res.end(JSON.stringify({ ...chapter, pages: [] }));
      return;
    }
    if ((req.method === 'PUT' && one) || (req.method === 'POST' && url.pathname === '/api/chapters')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      // A slow save leaves room for a second call to run its check meanwhile.
      await sleep(100);
      if (req.method === 'POST') {
        posts.push(body);
        add(9000 + posts.length, body.book_id, body.name);
        res.end(JSON.stringify(chapters.get(9000 + posts.length)));
        return;
      }
      const id = Number(one![1]);
      puts.push({ id, body });
      const chapter = Object.assign(chapters.get(id), body);
      res.end(JSON.stringify(chapter));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'update_chapter', arguments: args });
  const ok = async (args: Record<string, unknown>) => {
    const result = await call(args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as any[])[0].text);
  };
  const refused = async (args: Record<string, unknown>, pattern: RegExp) => {
    const before = puts.length;
    const result = await call(args);
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match(errorText(result), pattern);
    assert.equal(puts.length, before, 'a refused rename must not save');
    return errorText(result);
  };

  try {
    const tool = (await client.listTools()).tools.find(t => t.name === 'update_chapter');
    assert.equal((tool?.inputSchema.properties as any)?.allow_duplicate?.type, 'boolean');

    // Another chapter's name, in any case, spacing or Unicode form, is refused.
    listings.length = 0;
    const text = await refused({ id: 1, name: '  network SETUP ' }, /already has another chapter named "Network Setup"/);
    assert.match(text, /chapter id 2\b/);
    assert.ok(text.includes(`http://127.0.0.1:${port}/books/manual/chapter/network-setup`), text);
    assert.match(text, /Nothing was changed/);
    assert.match(text, /allow_duplicate: true/);
    assert.deepEqual(listings.map(params => params.get('filter[book_id]')), ['2']);
    await refused({ id: 1, name: 'CAFE\u0301' }, /chapter id 3\b/);
    await refused({ id: 1, name: 'Network Setup', allow_duplicate: false }, /chapter id 2\b/);
    assert.equal(chapters.get(1).name, 'Setup');

    // The chapter's own name is not another chapter's: changing its case is saved without a listing.
    listings.length = 0;
    const recased = await ok({ id: 1, name: 'SETUP', description: 'First steps' });
    assert.equal(recased.name, 'SETUP');
    assert.deepEqual(puts.at(-1), { id: 1, body: { name: 'SETUP', description: 'First steps' } });
    assert.equal(listings.length, 0);

    // Keeping a name the book already holds twice is not a rename, so it is not refused.
    await ok({ id: 4, name: 'Notes', description: 'Kept' });
    assert.equal(chapters.get(4).description, 'Kept');

    // Without a name nothing is read or listed.
    const readsBefore = reads.length;
    listings.length = 0;
    await ok({ id: 2, description: 'Only the description' });
    assert.deepEqual(puts.at(-1), { id: 2, body: { description: 'Only the description' } });
    assert.equal(reads.length, readsBefore);
    assert.equal(listings.length, 0);

    // A name no other chapter has is saved after the check.
    listings.length = 0;
    const renamed = await ok({ id: 1, name: 'Install' });
    assert.equal(renamed.name, 'Install');
    assert.deepEqual(puts.at(-1), { id: 1, body: { name: 'Install' } });
    assert.equal(listings.length, 1);

    // allow_duplicate skips the read and the check, and is never sent to BookStack.
    const readsBeforeAllow = reads.length;
    listings.length = 0;
    await ok({ id: 1, name: 'Network Setup', allow_duplicate: true });
    assert.deepEqual(puts.at(-1), { id: 1, body: { name: 'Network Setup' } });
    assert.equal(reads.length, readsBeforeAllow);
    assert.equal(listings.length, 0);

    // A rename that also moves the chapter is checked against the book it moves to.
    listings.length = 0;
    await refused({ id: 3, book_id: 3, name: 'operations' }, /Book 3 already has another chapter named "Operations" \(chapter id 10\b/);
    assert.deepEqual(listings.map(params => params.get('filter[book_id]')), ['3']);
    await ok({ id: 3, book_id: 3, name: 'Setup' });
    assert.deepEqual(puts.at(-1), { id: 3, body: { name: 'Setup', book_id: 3 } });
    assert.equal(chapters.get(3).book_id, 3);

    // A create and a rename to one new name in parallel: the second sees the first and is refused.
    const writesBefore = posts.length + puts.length;
    const racing = await Promise.all([
      client.callTool({ name: 'create_chapter', arguments: { book_id: 2, name: 'Glossary' } }),
      call({ id: 5, name: 'glossary' })
    ]);
    assert.equal(racing.filter(result => result.isError === true).length, 1, JSON.stringify(racing));
    assert.equal(posts.length + puts.length, writesBefore + 1);

    // When the check cannot run, nothing is changed and the caller is told so.
    await refused({ id: 99, name: 'Anything' }, /Could not read chapter 99 to check its new name.*404.*Nothing was changed/);
    await refused({ id: 20, name: 'Anything' }, /Could not list book 4's chapters.*HTTP 500.*Nothing was changed/);
    await refused({ id: 30, name: 'Missing' }, /only the first 10000 were checked.*Nothing was changed.*allow_duplicate: true to rename the chapter/);
    const invalid = await call({ id: 1, name: 'Other', allow_duplicate: 'yes' });
    assert.equal(invalid.isError, true);
    assert.equal(chapters.get(1).name, 'Network Setup');
  } finally {
    await close();
  }
});
