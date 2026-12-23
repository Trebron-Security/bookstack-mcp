import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BookStackClient, mergeTags, MAX_TAG_LENGTH, trimAsBookStack } from './bookstack-client.js';

const tag = (name: string, value = '') => ({ name, value });

test('mergeTags appends new tags after the existing ones, without duplicates', () => {
  const current = [tag('Environment', 'Dev'), tag('Reviewed')];
  const { tags, notFound } = mergeTags(current, {
    add: [{ name: 'Owner', value: 'Docs' }, { name: 'Environment', value: 'Dev' }, { name: 'Owner', value: 'Docs' }, { name: 'Environment', value: 'Prod' }]
  });
  assert.deepEqual(tags, [tag('Environment', 'Dev'), tag('Reviewed'), tag('Owner', 'Docs'), tag('Environment', 'Prod')]);
  assert.deepEqual(notFound, []);
  assert.deepEqual(current, [tag('Environment', 'Dev'), tag('Reviewed')], 'the input list is not modified');
});

test('mergeTags removes by name, or by name and value', () => {
  const current = [tag('Status', 'Draft'), tag('Team', 'Docs'), tag('Status', 'Review')];
  assert.deepEqual(mergeTags(current, { remove: [{ name: 'Status' }] }).tags, [tag('Team', 'Docs')]);
  assert.deepEqual(mergeTags(current, { remove: [{ name: 'Status', value: 'Draft' }] }).tags, [tag('Team', 'Docs'), tag('Status', 'Review')]);
  // An empty value names the name-only tag, not every value.
  assert.deepEqual(mergeTags([tag('Reviewed'), tag('Reviewed', 'yes')], { remove: [{ name: 'Reviewed', value: '' }] }).tags, [tag('Reviewed', 'yes')]);
});

test('mergeTags applies removals before additions, so a value can be changed', () => {
  const current = [tag('Status', 'Draft'), tag('Team', 'Docs')];
  const { tags } = mergeTags(current, { remove: [{ name: 'Status' }], add: [{ name: 'Status', value: 'Done' }] });
  assert.deepEqual(tags, [tag('Team', 'Docs'), tag('Status', 'Done')]);
});

test('mergeTags reports removals that matched nothing and matches exactly after trimming', () => {
  const current = [tag('Status', 'Draft')];
  const { tags, notFound } = mergeTags(current, {
    remove: [{ name: 'status' }, { name: 'Status', value: 'Done' }],
    add: [{ name: '  Status ', value: ' Draft  ' }]
  });
  assert.deepEqual(tags, current, 'case differs, so nothing is removed; the trimmed addition already exists');
  assert.deepEqual(notFound, [{ name: 'status' }, { name: 'Status', value: 'Done' }]);
});

test('mergeTags trims names and values as BookStack does, which is more than trim() does', () => {
  const current = [tag('Status', 'Draft')];
  // BookStack would store this addition as Status: Draft, which is already there.
  assert.deepEqual(mergeTags(current, { add: [{ name: 'Status\u200b', value: '\u00adDraft\0' }] }).tags, current);
  assert.deepEqual(mergeTags(current, { remove: [{ name: '\u2060Status\u200b' }] }).tags, []);
  // A name of only such characters would be stored empty, and BookStack drops the tag.
  assert.throws(() => mergeTags([], { add: [{ name: '\u200b\u00a0' }] }), /add\[0\]\.name must not be blank/);
});

test('mergeTags leaves tags it was not asked about alone, including existing duplicates', () => {
  const current = [tag('Reviewed'), tag('Reviewed'), tag('Team', 'Docs')];
  assert.deepEqual(mergeTags(current, { add: [{ name: 'Reviewed' }] }).tags, current);
  assert.deepEqual(mergeTags(current, { remove: [{ name: 'Team' }] }).tags, [tag('Reviewed'), tag('Reviewed')]);
});

test('mergeTags refuses empty requests, blank names and oversized lists', () => {
  assert.throws(() => mergeTags([], {}), /at least one tag/);
  assert.throws(() => mergeTags([], { add: [], remove: [] }), /at least one tag/);
  assert.throws(() => mergeTags([], { add: [{ name: '   ' }] }), /add\[0\]\.name must not be blank/);
  assert.throws(() => mergeTags([], { remove: [{ name: 'ok' }, { name: '' }] }), /remove\[1\]\.name must not be blank/);
  assert.throws(() => mergeTags([], { add: [{ name: 'x', value: 1 as any }] }), /add\[0\]\.value must be a string/);
  assert.throws(() => mergeTags([], { add: Array.from({ length: 101 }, (_, i) => ({ name: `t${i}` })) }), /at most 100/);
});

test('mergeTags refuses additions named "0", which BookStack drops', () => {
  // TagRepo keeps a tag only if PHP's boolval() of the trimmed name is true, and boolval('0') is false.
  for (const name of ['0', ' 0 ', '\u200b0\0']) {
    assert.throws(() => mergeTags([tag('Keep')], { add: [{ name: 'ok' }, { name, value: 'x' }] }),
      /add\[1\]\.name must not be "0" once trimmed; BookStack would drop the tag without an error\./, JSON.stringify(name));
  }
  // Other names that start with or look like 0 are kept, and so is a value of "0".
  assert.deepEqual(mergeTags([], { add: [{ name: '00' }, { name: '0.0' }, { name: '-0' }, { name: 'Count', value: '0' }] }).tags,
    [tag('00'), tag('0.0'), tag('-0'), tag('Count', '0')]);
  // A removal is only compared with stored tags, and no stored tag can be named "0".
  assert.deepEqual(mergeTags([tag('Keep')], { remove: [{ name: '0' }] }).notFound, [{ name: '0' }]);
});

test('mergeTags refuses additions longer than BookStack stores, so a repeat cannot add a cut copy', () => {
  assert.equal(MAX_TAG_LENGTH, 191);
  const long = `https://example.com/${'a'.repeat(230)}`;
  // BookStack keeps the first 191 characters; resending the full value used to append it again.
  assert.throws(() => mergeTags([tag('Source', long.slice(0, 191))], { add: [{ name: 'Source', value: long }] }),
    /add\[0\]\.value is longer than 191 characters/);
  assert.throws(() => mergeTags([], { add: [{ name: 'ok' }, { name: 'n'.repeat(192) }] }), /add\[1\]\.name is longer than 191 characters/);
  // Exactly 191 is kept whole, so a repeat matches the stored tag and adds nothing.
  const fits = 'v'.repeat(191);
  assert.deepEqual(mergeTags([], { add: [{ name: 'n'.repeat(191), value: fits }] }).tags, [tag('n'.repeat(191), fits)]);
  assert.deepEqual(mergeTags([tag('Source', fits)], { add: [{ name: 'Source', value: fits }] }).tags, [tag('Source', fits)]);
  // Lengths are measured after trimming, as BookStack trims before it stores.
  assert.deepEqual(mergeTags([], { add: [{ name: 'Source', value: `  ${fits}  ` }] }).tags, [tag('Source', fits)]);
  // BookStack trims every request string with Laravel's Str::trim, which strips NBSP as
  // JavaScript's trim() does, and also NUL and invisible characters such as U+200B.
  assert.deepEqual(mergeTags([], { add: [{ name: 'Source', value: `\u00a0${fits}\u00a0` }] }).tags, [tag('Source', fits)]);
  assert.deepEqual(mergeTags([], { add: [{ name: 'Source', value: `\u200b${fits}\0` }] }).tags, [tag('Source', fits)]);
  assert.throws(() => mergeTags([], { add: [{ name: 'Source', value: `\u00a0${fits}v\u00a0` }] }), /add\[0\]\.value is longer/);
  // MySQL counts characters, not UTF-16 units: 191 emoji fit although their .length is 382.
  const emoji = '\u{1F600}'.repeat(191);
  assert.deepEqual(mergeTags([], { add: [{ name: 'Mood', value: emoji }] }).tags, [tag('Mood', emoji)]);
  assert.throws(() => mergeTags([], { add: [{ name: 'Mood', value: `${emoji}\u{1F600}` }] }), /add\[0\]\.value/);
  // Removals are only compared, never saved, so a long name is not refused.
  assert.deepEqual(mergeTags([tag('Keep')], { remove: [{ name: 'n'.repeat(300) }] }).notFound, [{ name: 'n'.repeat(300) }]);
});

test('create and update tools refuse full tag lists BookStack would save cut short or drop tags from', async () => {
  const saves: { method: string; path: string; body: any }[] = [];
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const path = req.url!.split('?')[0];
    if (req.method === 'GET') {
      res.end(JSON.stringify(path === '/api/books' ? { data: [{ id: 2, slug: 'handbook' }], total: 1 } : { id: 2, slug: 'handbook' }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    saves.push({ method: req.method!, path, body });
    res.end(JSON.stringify({ id: 1, book_id: 2, slug: 'item', name: 'Item', revision_count: 1, ...body }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const client = new BookStackClient({
    baseUrl: `http://127.0.0.1:${(api.address() as any).port}`,
    tokenId: 'test', tokenSecret: 'test', enableWrite: true, privateSlugCache: true
  });
  type Tags = Array<{ name: string; value: string }>;
  const writes: Record<string, (tags: Tags) => Promise<unknown>> = {
    create_book: tags => client.createBook({ name: 'Book', tags }),
    update_book: tags => client.updateBook(1, { tags }),
    create_chapter: tags => client.createChapter({ book_id: 2, name: 'Chapter', tags }),
    update_chapter: tags => client.updateChapter(1, { tags }),
    create_page: tags => client.createPage({ book_id: 2, name: 'Page', markdown: 'x', tags }, { includeContent: false }),
    update_page: tags => client.updatePage(1, { tags }, { includeContent: false }),
    create_shelf: tags => client.createShelf({ name: 'Shelf', tags }),
    update_shelf: tags => client.updateShelf(1, { tags }),
  };
  try {
    for (const [tool, write] of Object.entries(writes)) {
      await assert.rejects(write([tag('Keep'), tag('Source', `https://example.com/${'a'.repeat(172)}`)]),
        /tags\[1\]\.value is longer than 191 characters, the most BookStack stores; it would be saved cut short\.$/, tool);
      await assert.rejects(write([tag(` ${'n'.repeat(192)} `, 'x')]), /tags\[0\]\.name is longer than 191 characters/, tool);
      // MySQL counts characters, so 192 emoji are refused although 191 fit.
      await assert.rejects(write([tag('Mood', '\u{1F600}'.repeat(192))]), /tags\[0\]\.value is longer/, tool);
      // BookStack drops a tag whose trimmed name is empty or "0", and saves the rest.
      await assert.rejects(write([tag('Keep'), tag('\u200b0 ', 'x')]),
        /tags\[1\]\.name must not be "0" once trimmed; BookStack would drop the tag without an error\.$/, tool);
      await assert.rejects(write([tag('Keep'), tag('\u00a0\0', 'x')]),
        /tags\[1\]\.name must not be blank; BookStack would drop the tag without an error\.$/, tool);
      await assert.rejects(write([tag('', 'x')]), /tags\[0\]\.name must not be blank/, tool);
    }
    assert.deepEqual(saves, [], 'a refused list must not reach BookStack');

    // The longest stored length, measured after trimming and in code points, is sent as given,
    // and so are names that only look like 0 and a value of "0".
    const fits = [tag('n'.repeat(191), `  ${'v'.repeat(191)}  `), tag('Mood', '\u{1F600}'.repeat(191)),
      tag('Source', `\u00a0${'v'.repeat(191)}\u200b`), tag('00'), tag('Count', '0')];
    for (const [tool, write] of Object.entries(writes)) {
      await write(fits);
      assert.deepEqual(saves.at(-1)?.body.tags, fits, tool);
    }
    assert.equal(saves.length, Object.keys(writes).length);
  } finally {
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});

// A mock BookStack that follows the API's update semantics: a PUT changes only the
// fields it sends; tags replace the whole list, in order, with names and values
// trimmed as BookStack trims them and any tag whose trimmed name is empty or "0"
// dropped, as TagRepo drops it; a shelf's books change only when books is sent; a
// page update without html or markdown keeps its content and increments revision_count.
type Entity = Record<string, any>;
const keptByBookStack = (name: string) => name !== '' && name !== '0';
const PLURALS: Record<string, string> = { pages: 'page', books: 'book', chapters: 'chapter', shelves: 'shelf' };

function seed(): Record<string, Entity> {
  const stored = (tags: Array<{ name: string; value: string }>) => tags.map((t, order) => ({ ...t, order }));
  return {
    '/api/pages/1': {
      id: 1, book_id: 2, chapter_id: 0, slug: 'runbook', name: 'Runbook', editor: 'wysiwyg', revision_count: 3,
      raw_html: '<p id="bkmrk-a">Alpha {{@7#bkmrk-x}}</p>', html: '<p id="bkmrk-a">Alpha included</p>', markdown: '',
      updated_at: '2026-12-01T00:00:00.000000Z', tags: stored([tag('Environment', 'Dev'), tag('Reviewed')])
    },
    '/api/pages/2': {
      id: 2, book_id: 2, slug: 'notes', name: 'Notes', editor: 'markdown', revision_count: 1,
      markdown: '# Notes\n\nKeep me.', html: '<h1>Notes</h1><p>Keep me.</p>', tags: []
    },
    '/api/pages/3': { id: 3, book_id: 2, slug: 'jumpy', name: 'Jumpy', editor: 'markdown', markdown: 'x', revision_count: 5, tags: [] },
    // An item read without tags must not be written: merging needs the current list.
    '/api/pages/4': { id: 4, book_id: 2, slug: 'tagless', name: 'Tagless', markdown: 'x', revision_count: 1 },
    '/api/books/2': {
      id: 2, slug: 'handbook', name: 'Handbook', description: 'Team handbook',
      description_html: '<p>Team <a href="https://example.com/">handbook</a></p>',
      contents: [{ id: 1, type: 'page', name: 'Runbook' }],
      tags: stored([tag('Status', 'Draft'), tag('Team', 'Docs'), tag('Status', 'Review')])
    },
    '/api/chapters/5': {
      id: 5, book_id: 2, slug: 'setup', name: 'Setup', description: 'How to set up',
      description_html: '<p>How to set up</p>', priority: 4, tags: stored([tag('Audience', 'Admins')])
    },
    '/api/shelves/6': {
      id: 6, slug: 'team-docs', name: 'Team docs', description: 'Shelf', description_html: '<p>Shelf</p>',
      books: [{ id: 2, name: 'Handbook', slug: 'handbook' }, { id: 3, name: 'Other', slug: 'other' }], tags: []
    },
    '/api/chapters/7': { id: 7, book_id: 2, slug: 'limited', name: 'Rate limited', tags: stored([tag('Keep', 'me')]) },
    '/api/books/8': { id: 8, slug: 'busy', name: 'Busy', tags: [] },
    '/api/books/9': { id: 9, slug: 'locked', name: 'Locked', tags: stored([tag('Keep', 'me')]) },
    '/api/pages/10': { id: 10, book_id: 2, slug: 'busy-page', name: 'Busy page', markdown: 'x', revision_count: 1, tags: [] },
    // Stores tag values in a narrower column than the current schema, cutting them short.
    '/api/books/11': { id: 11, slug: 'narrow', name: 'Narrow', tags: [] },
    // Items whose saves the mock holds, so a second call can arrive while one is in flight.
    '/api/books/12': { id: 12, slug: 'held', name: 'Held', tags: stored([tag('A')]) },
    '/api/chapters/13': { id: 13, book_id: 2, slug: 'held-chapter', name: 'Held chapter', tags: stored([tag('A')]) },
    '/api/shelves/14': { id: 14, slug: 'held-shelf', name: 'Held shelf', books: [{ id: 2 }], tags: stored([tag('A')]) },
  };
}

test('update_tags merges tags and saves only the tag list, through MCP', async (t) => {
  let entities = seed();
  const writes: { path: string; body: any; status: number }[] = [];
  const slowGets = new Set(['/api/books/8', '/api/pages/10']);
  const heldPuts = new Set(['/api/books/12', '/api/chapters/13', '/api/shelves/14']);
  // Called when a PUT to the path arrives, before the mock applies it.
  const putReceived = new Map<string, () => void>();
  let rateLimitChapter7 = true;

  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const path = req.url!.split('?')[0];
    if (req.method === 'GET' && path === '/api/books') {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'handbook' }], total: 1 }));
      return;
    }
    const entity = entities[path];
    const match = path.match(/^\/api\/(\w+)\/\d+$/);
    if (!entity || !match || !PLURALS[match[1]]) { res.writeHead(404).end('{}'); return; }
    if (req.method === 'GET') {
      if (slowGets.has(path)) await sleep(40);
      res.end(JSON.stringify(entity));
      return;
    }
    if (req.method !== 'PUT') { res.writeHead(405).end('{}'); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (path === '/api/books/9') {
      writes.push({ path, body, status: 403 });
      res.writeHead(403).end(JSON.stringify({ error: { message: 'No permission' } }));
      return;
    }
    if (path === '/api/chapters/7' && rateLimitChapter7) {
      // The save is refused, and another client adds a tag while this one waits.
      rateLimitChapter7 = false;
      writes.push({ path, body, status: 429 });
      entity.tags = [...entity.tags, { name: 'External', value: 'yes', order: entity.tags.length }];
      res.writeHead(429, { 'Retry-After': '0' }).end(JSON.stringify({ error: { message: 'Too Many Attempts.' } }));
      return;
    }
    const received = putReceived.get(path);
    putReceived.delete(path);
    received?.();
    if (heldPuts.has(path)) await sleep(80);
    writes.push({ path, body, status: 200 });
    for (const [key, value] of Object.entries(body)) {
      if (key === 'tags') {
        const column = path === '/api/books/11' ? 5 : Infinity;
        entity.tags = (value as any[])
          .map(t => ({ name: trimAsBookStack(String(t.name)), value: trimAsBookStack(String(t.value ?? '')).slice(0, column) }))
          .filter(t => keptByBookStack(t.name))
          .map((t, order) => ({ ...t, order }));
      } else {
        entity[key] = value;
      }
    }
    if (match[1] === 'pages') entity.revision_count += path === '/api/pages/3' ? 2 : 1;
    entity.updated_at = `2026-12-02T00:00:0${writes.length % 10}.000000Z`;
    res.end(JSON.stringify(entity));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const connect = async (enableWrite: boolean) => {
    const client = new Client({ name: 'bookstack-update-tags', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
      env: {
        ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
        BOOKSTACK_BASE_URL: base,
        BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
        BOOKSTACK_ENABLE_WRITE: String(enableWrite)
      },
      stderr: 'pipe'
    });
    await client.connect(transport);
    return client;
  };

  const client = await connect(true);
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'update_tags', arguments: args });
  const ok = async (args: Record<string, unknown>) => {
    const result = await call(args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as any[])[0].text);
  };
  const fails = async (args: Record<string, unknown>, pattern: RegExp) => {
    const before = writes.length;
    const result = await call(args);
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match((result.content as any[])[0].text, pattern);
    assert.equal(writes.length, before, 'a refused call must not write');
  };
  const plain = (path: string) => entities[path].tags.map(({ name, value }: any) => ({ name, value }));

  try {
    await t.test('is registered as an idempotent write tool', async () => {
      const tool = (await client.listTools()).tools.find(entry => entry.name === 'update_tags');
      assert.ok(tool);
      assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), ['id', 'type']);
      for (const key of ['add', 'remove']) assert.ok(key in (tool.inputSchema.properties as object), key);
      assert.equal(tool.annotations?.readOnlyHint, false);
      assert.equal(tool.annotations?.destructiveHint, true);
      assert.equal(tool.annotations?.idempotentHint, true);
      // BookStack before v21.08 empties a page saved without html or markdown, which is what
      // a tags-only save sends, so the claim that content is kept names the version it holds on.
      assert.match(tool.description ?? '', /page content only on BookStack v21\.08\+; older versions clear it/);
    });

    await t.test('HTML page: merges, sends only tags, and keeps the stored source', async () => {
      const result = await ok({ type: 'page', id: 1, add: [{ name: 'Owner', value: 'Docs' }, { name: 'Environment', value: 'Dev' }, { name: 'Owner', value: 'Docs' }] });
      const after = [tag('Environment', 'Dev'), tag('Reviewed'), tag('Owner', 'Docs')];
      assert.deepEqual(writes.at(-1), { path: '/api/pages/1', body: { tags: after }, status: 200 });
      assert.deepEqual(result, {
        type: 'page', id: 1, name: 'Runbook', changed: true,
        before: [tag('Environment', 'Dev'), tag('Reviewed')], after,
        url: `${base}/books/handbook/page/runbook`
      });
      const page = entities['/api/pages/1'];
      assert.equal(page.raw_html, '<p id="bkmrk-a">Alpha {{@7#bkmrk-x}}</p>');
      assert.equal(page.html, '<p id="bkmrk-a">Alpha included</p>');
      assert.equal(page.markdown, '');
      assert.equal(page.name, 'Runbook');
      assert.equal(page.editor, 'wysiwyg');
    });

    await t.test('Markdown page: keeps the Markdown source', async () => {
      await ok({ type: 'page', id: '2', add: [{ name: 'Reviewed' }] });
      assert.deepEqual(writes.at(-1)?.body, { tags: [tag('Reviewed')] });
      assert.equal(entities['/api/pages/2'].markdown, '# Notes\n\nKeep me.');
    });

    await t.test('book: removes by name, keeping name and description', async () => {
      const result = await ok({ type: 'book', id: 2, remove: [{ name: 'Status' }] });
      assert.deepEqual(writes.at(-1), { path: '/api/books/2', body: { tags: [tag('Team', 'Docs')] }, status: 200 });
      assert.deepEqual(result.before, [tag('Status', 'Draft'), tag('Team', 'Docs'), tag('Status', 'Review')]);
      assert.deepEqual(result.after, [tag('Team', 'Docs')]);
      assert.equal(result.url, `${base}/books/handbook`);
      const book = entities['/api/books/2'];
      assert.equal(book.name, 'Handbook');
      assert.equal(book.description, 'Team handbook');
      assert.equal(book.description_html, '<p>Team <a href="https://example.com/">handbook</a></p>');
      for (const key of ['contents', 'description', 'description_html']) assert.equal(key in result, false, key);
    });

    await t.test('book: removes by name and value only', async () => {
      entities = seed();
      const result = await ok({ type: 'book', id: 2, remove: [{ name: 'Status', value: 'Draft' }] });
      assert.deepEqual(result.after, [tag('Team', 'Docs'), tag('Status', 'Review')]);
      assert.deepEqual(plain('/api/books/2'), result.after);
    });

    await t.test('chapter: remove then add changes a value and keeps location', async () => {
      const result = await ok({ type: 'chapter', id: 5, remove: [{ name: 'Audience' }], add: [{ name: 'Audience', value: 'Everyone' }, { name: 'Level', value: 'Basic' }] });
      assert.deepEqual(writes.at(-1)?.body, { tags: [tag('Audience', 'Everyone'), tag('Level', 'Basic')] });
      assert.equal(result.url, `${base}/books/handbook/chapter/setup`);
      const chapter = entities['/api/chapters/5'];
      assert.equal(chapter.book_id, 2);
      assert.equal(chapter.priority, 4);
      assert.equal(chapter.description_html, '<p>How to set up</p>');
    });

    await t.test('shelf: saves tags without books, so book membership is unchanged', async () => {
      const result = await ok({ type: 'bookshelf', id: 6, add: [{ name: 'Collection', value: 'Docs' }] });
      assert.deepEqual(writes.at(-1), { path: '/api/shelves/6', body: { tags: [tag('Collection', 'Docs')] }, status: 200 });
      assert.equal(result.type, 'shelf');
      assert.equal(result.url, `${base}/shelves/team-docs`);
      assert.deepEqual(entities['/api/shelves/6'].books.map((book: any) => book.id), [2, 3]);
      assert.equal(entities['/api/shelves/6'].name, 'Team docs');
    });

    await t.test('no-op changes do not write', async () => {
      entities = seed();
      const before = writes.length;
      const existing = await ok({ type: 'page', id: 1, add: [{ name: ' Environment ', value: 'Dev ' }, { name: 'Reviewed', value: '' }] });
      assert.equal(existing.changed, false);
      assert.deepEqual(existing.after, existing.before);
      assert.equal('not_found' in existing, false);
      const missing = await ok({ type: 'book', id: 2, remove: [{ name: 'Nope' }, { name: 'Team', value: 'Other' }] });
      assert.equal(missing.changed, false);
      assert.deepEqual(missing.not_found, [{ name: 'Nope' }, { name: 'Team', value: 'Other' }]);
      assert.equal(writes.length, before);
      assert.equal(entities['/api/pages/1'].revision_count, 3, 'a no-op must not bump the page revision count');
    });

    await t.test('reports removals that matched nothing alongside a real change', async () => {
      const result = await ok({ type: 'chapter', id: 5, remove: [{ name: 'Missing' }], add: [{ name: 'New' }] });
      assert.equal(result.changed, true);
      assert.deepEqual(result.not_found, [{ name: 'Missing' }]);
    });

    await t.test('invalid requests never reach BookStack', async () => {
      await fails({ type: 'page', id: 1 }, /at least one tag/);
      await fails({ type: 'page', id: 1, add: [], remove: [] }, /at least one tag/);
      await fails({ type: 'page', id: 1, add: [{ name: '   ' }] }, /add\[0\]\.name/);
      await fails({ type: 'page', id: 1, remove: [{ name: '' }] }, /remove\[0\]\.name/);
      await fails({ type: 'page', id: 1, add: [{ name: 'x', value: 1 }] }, /add\[0\]\.value/);
      await fails({ type: 'page', id: 1, add: [{ name: 'x', extra: true }] }, /Unrecognized key.*extra/);
      await fails({ type: 'attachment', id: 1, add: [{ name: 'x' }] }, / at type/);
      await fails({ type: 'page', id: 0, add: [{ name: 'x' }] }, / at id/);
      await fails({ type: 'page', id: 1.5, add: [{ name: 'x' }] }, / at id/);
      await fails({ type: 'page', id: 1, add: Array.from({ length: 101 }, (_, i) => ({ name: `t${i}` })) }, / at add/);
      await fails({ type: 'page', id: 1, add: [{ name: 'Source', value: 'v'.repeat(192) }] }, /add\[0\]\.value is longer than 191 characters/);
      await fails({ type: 'book', id: 2, add: [{ name: 'n'.repeat(192) }] }, /add\[0\]\.name is longer than 191 characters/);
      await fails({ type: 'chapter', id: 5, add: [{ name: 'Keep' }, { name: ' 0', value: 'x' }] }, /add\[1\]\.name must not be "0" once trimmed/);
    });

    await t.test('a full tag list with a tag BookStack would drop is refused', async () => {
      for (const [name, message] of [['0', /tags\[1\]\.name must not be "0" once trimmed/], ['\u200b', /tags\[1\]\.name must not be blank/]] as const) {
        const before = writes.length;
        const result = await client.callTool({ name: 'update_chapter', arguments: { id: 5, tags: [tag('Keep'), tag(name, 'x')] } });
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.match((result.content as any[])[0].text, message);
        assert.equal(writes.length, before, 'a refused list must not write');
      }
    });

    await t.test('update_tags matches tags a full-list save stored trimmed', async () => {
      // BookStack stores the name without the zero-width space, so the addition is already there.
      const replaced = await client.callTool({ name: 'update_chapter', arguments: { id: 5, tags: [tag('Owner\u200b', '\u00adDocs')] } });
      assert.notEqual(replaced.isError, true, JSON.stringify(replaced));
      assert.deepEqual(plain('/api/chapters/5'), [tag('Owner', 'Docs')]);
      const result = await ok({ type: 'chapter', id: 5, add: [{ name: 'Owner', value: 'Docs' }] });
      assert.equal(result.changed, false);
    });

    await t.test('a full tag list with a value too long to store is refused with the same message', async () => {
      const before = writes.length;
      const result = await client.callTool({ name: 'update_page', arguments: { id: 1, tags: [tag('Keep'), tag('Source', 'v'.repeat(192))] } });
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match((result.content as any[])[0].text, /tags\[1\]\.value is longer than 191 characters, the most BookStack stores/);
      assert.equal(writes.length, before, 'a refused list must not write');
      assert.deepEqual(plain('/api/pages/1'), [tag('Environment', 'Dev'), tag('Reviewed')]);
    });

    await t.test('a value of the longest stored length is saved whole, and a repeat adds nothing', async () => {
      const value = `https://example.com/${'a'.repeat(171)}`;
      assert.equal(value.length, 191);
      const first = await ok({ type: 'chapter', id: 5, add: [{ name: 'Source', value }] });
      assert.equal(first.changed, true);
      const before = writes.length;
      const repeat = await ok({ type: 'chapter', id: 5, add: [{ name: 'Source', value }] });
      assert.equal(repeat.changed, false);
      assert.equal(writes.length, before, 'the repeat must not save again');
      assert.equal(plain('/api/chapters/5').filter((t: any) => t.name === 'Source').length, 1);
    });

    await t.test('tags BookStack saved differently from those sent are reported', async () => {
      const result = await ok({ type: 'book', id: 11, add: [{ name: 'Source', value: 'abcdefgh' }] });
      assert.equal(result.changed, true);
      assert.deepEqual(result.after, [tag('Source', 'abcde')]);
      assert.match(result.warning, /saved tags that differ from the ones sent/);
    });

    await t.test('an item read without tags is refused', async () => {
      await fails({ type: 'page', id: 4, add: [{ name: 'x' }] }, /did not return the page's tags/);
    });

    await t.test('BookStack permission errors surface and change nothing', async () => {
      const result = await call({ type: 'book', id: 9, add: [{ name: 'x' }] });
      assert.equal(result.isError, true);
      assert.match((result.content as any[])[0].text, /403/);
      assert.deepEqual(plain('/api/books/9'), [tag('Keep', 'me')]);
    });

    await t.test('a rate-limited save re-reads and keeps tags added in the meantime', async () => {
      const result = await ok({ type: 'chapter', id: 7, add: [{ name: 'Mine' }] });
      const attempts = writes.filter(write => write.path === '/api/chapters/7');
      assert.deepEqual(attempts.map(write => write.status), [429, 200]);
      assert.deepEqual(attempts[0].body, { tags: [tag('Keep', 'me'), tag('Mine')] });
      assert.deepEqual(attempts[1].body, { tags: [tag('Keep', 'me'), tag('External', 'yes'), tag('Mine')] });
      assert.deepEqual(result.after, [tag('Keep', 'me'), tag('External', 'yes'), tag('Mine')]);
    });

    await t.test('a concurrent page save during the update is reported', async () => {
      const result = await ok({ type: 'page', id: 3, add: [{ name: 'x' }] });
      assert.match(result.warning, /another edit may have been saved concurrently/);
    });

    await t.test('parallel calls on one item are serialized, so no tag is lost', async () => {
      for (const [type, id, path] of [['book', 8, '/api/books/8'], ['page', 10, '/api/pages/10']] as const) {
        const results = await Promise.all(['A', 'B', 'C'].map(name => ok({ type, id, add: [{ name }] })));
        assert.ok(results.every(result => result.changed));
        assert.deepEqual(plain(path).map((t: any) => t.name).sort(), ['A', 'B', 'C']);
      }
    });

    await t.test('update_tags waits for a full-list update of the same item from this server', async () => {
      const replaceTools = { book: 'update_book', chapter: 'update_chapter', shelf: 'update_shelf' } as const;
      for (const [type, id, path] of [['book', 12, '/api/books/12'], ['chapter', 13, '/api/chapters/13'], ['shelf', 14, '/api/shelves/14']] as const) {
        const received = new Promise<void>(resolve => putReceived.set(path, resolve));
        const replace = client.callTool({ name: replaceTools[type], arguments: { id, tags: [tag('A'), tag('X')] } });
        // The full-list save is now in flight and held by the mock. Without a shared
        // lock, update_tags would read [A] here and then save [A, Y] over [A, X].
        await received;
        const [replaced, result] = await Promise.all([replace, ok({ type, id, add: [{ name: 'Y' }] })]);
        assert.notEqual(replaced.isError, true, JSON.stringify(replaced));
        assert.deepEqual(result.before, [tag('A'), tag('X')], `${type}: update_tags read after the full-list save`);
        assert.deepEqual(plain(path), [tag('A'), tag('X'), tag('Y')], `${type}: no tag lost`);
      }
    });
  } finally {
    await client.close();
  }

  const readOnly = await connect(false);
  try {
    const names = (await readOnly.listTools()).tools.map(tool => tool.name);
    assert.equal(names.includes('update_tags'), false, 'write tool must not be registered in read-only mode');
    const before = writes.length;
    const denied = await readOnly.callTool({ name: 'update_tags', arguments: { type: 'page', id: 1, add: [{ name: 'x' }] } });
    assert.equal(denied.isError, true);
    assert.equal(writes.length, before, 'read-only clients must not write tags');
  } finally {
    await readOnly.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
