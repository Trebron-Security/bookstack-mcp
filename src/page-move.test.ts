import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// BookStack's page update looks up any chapter_id it is sent, so chapter_id 0 is a 404.
// Sent book_id alone, it moves the page to that book's top level.
test('update_page chapter_id 0 moves the page to a book top level', async () => {
  const requests: { method: string; url: string; body?: any }[] = [];
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const match = /^\/api\/pages\/(\d+)$/.exec(req.url ?? '');
    if (!match) {
      res.end(JSON.stringify({ data: [{ id: 7, slug: 'book' }], total: 1 }));
      return;
    }
    const id = Number(match[1]);
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method!, url: req.url!, ...(body ? { body } : {}) });
    if (req.method === 'GET') {
      // Page 2 comes back without a book_id.
      res.end(JSON.stringify(id === 1 ? { id, book_id: 7, chapter_id: 3, slug: 'page', markdown: 'x' } : { id }));
      return;
    }
    if ('chapter_id' in body && !(body.chapter_id >= 1)) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { code: 404, message: 'Chapter not found' } }));
      return;
    }
    res.end(JSON.stringify({ id, book_id: body.book_id ?? 7, chapter_id: body.chapter_id ?? 0, slug: 'page', markdown: 'x' }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const client = new Client({ name: 'bookstack-page-move', version: '1' });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
      BOOKSTACK_ENABLE_WRITE: 'true'
    },
    stderr: 'pipe'
  });
  const update = async (args: Record<string, unknown>) => {
    requests.length = 0;
    return await client.callTool({ name: 'update_page', arguments: { include_content: false, ...args } });
  };
  try {
    await client.connect(transport);

    await assertSaved(update({ id: 1, book_id: 12, chapter_id: 0, priority: 10 }));
    assert.deepEqual(requests, [
      { method: 'PUT', url: '/api/pages/1', body: { book_id: 12, priority: 10 } }
    ], 'with book_id, chapter_id 0 is sent as that book_id and the page is not read');

    await assertSaved(update({ id: 1, chapter_id: '0' }));
    assert.deepEqual(requests, [
      { method: 'GET', url: '/api/pages/1' },
      { method: 'PUT', url: '/api/pages/1', body: { book_id: 7 } }
    ], 'without book_id, chapter_id 0 is sent as the page\'s current book_id');

    await assertSaved(update({ id: 1, chapter_id: 5 }));
    assert.deepEqual(requests, [
      { method: 'PUT', url: '/api/pages/1', body: { chapter_id: 5 } }
    ], 'another chapter_id is sent as given');

    await assertSaved(update({ id: 1, book_id: 12, chapter_id: 5 }));
    assert.deepEqual(requests, [
      { method: 'PUT', url: '/api/pages/1', body: { book_id: 12, chapter_id: 5 } }
    ]);

    // Coerced, these would read as 0 and move the page; they are refused instead.
    for (const chapterId of [null, '', ' ', false, []]) {
      const refused = await update({ id: 1, name: 'renamed', chapter_id: chapterId });
      assert.equal(refused.isError, true, `chapter_id ${JSON.stringify(chapterId)} is refused`);
      assert.match(JSON.stringify(refused.content), /Expected a chapter ID, or 0 to move the page out of its chapter/);
      assert.deepEqual(requests, [], `chapter_id ${JSON.stringify(chapterId)} sends nothing`);
    }

    const unknownBook = await update({ id: 2, chapter_id: 0 });
    assert.equal(unknownBook.isError, true, 'a page read without a book_id is refused');
    assert.match(JSON.stringify(unknownBook.content), /Pass book_id with chapter_id 0/);
    assert.deepEqual(requests, [{ method: 'GET', url: '/api/pages/2' }], 'nothing is saved');
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});

async function assertSaved(result: Promise<any>): Promise<void> {
  const value = await result;
  assert.notEqual(value.isError, true, JSON.stringify(value));
}
