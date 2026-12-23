import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Arguments BookStack would truncate, clamp or silently ignore are refused before any
// request reaches BookStack. One server process serves every case.
test('tool arguments are checked before they reach BookStack', async (t) => {
  const requests: string[] = [];
  const api = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader('Content-Type', 'application/json');
    const id = /\/(\d+)(?:\?|$)/.exec(req.url!)?.[1];
    res.end(JSON.stringify(id
      ? { id: Number(id), book_id: 1, slug: `item-${id}`, name: `Item ${id}`, markdown: 'Body', html: '<p>Body</p>' }
      : { data: [], total: 0 }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'param-validation', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't' },
    stderr: 'pipe'
  });
  /** The BookStack requests one tool call made. */
  const call = async (name: string, args: Record<string, unknown>) => {
    requests.length = 0;
    const result = await client.callTool({ name, arguments: args });
    return { result, requests: [...requests] };
  };
  try {
    await client.connect(transport);

    // IDs, offsets and counts of the list, read and export tools are whole numbers in
    // BookStack's range.
    await t.test('fractional or out-of-range IDs, offsets and counts are refused', async () => {
      const lists = ['get_books', 'get_pages', 'get_chapters', 'get_shelves', 'get_attachments',
        'get_comments', 'get_revisions', 'find_users', 'get_recycle_bin'];
      const invalid: Array<[string, Record<string, unknown>]> = [];
      for (const name of lists) {
        for (const offset of [-1, 1.5]) invalid.push([name, { offset }]);
        for (const count of [0, 2.5, 501]) invalid.push([name, { count }]);
      }
      for (const id of [0, -1, 1.5, '2.5']) {
        for (const name of ['get_book', 'get_page', 'get_chapter', 'get_shelf', 'get_attachment', 'get_comment']) {
          invalid.push([name, { id }]);
        }
        for (const name of ['export_page', 'export_book', 'export_chapter']) {
          invalid.push([name, { id, format: 'markdown' }]);
        }
        invalid.push(['get_pages', { book_id: id }], ['get_pages', { chapter_id: id }],
          ['get_chapters', { book_id: id }], ['get_comments', { page_id: id }]);
      }
      for (const name of ['get_page', 'get_revision', 'get_revision_changes']) {
        invalid.push([name, { id: 1, offset: 1.5 }], [name, { id: 1, offset: -1 }]);
      }
      for (const [name, args] of invalid) {
        const { result, requests: sent } = await call(name, args);
        assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} must be refused`);
        assert.deepEqual(sent, [], `${name} ${JSON.stringify(args)} must not call BookStack`);
      }
    });

    await t.test('valid IDs, offsets, counts and defaults are passed on unchanged', async () => {
      const query = (url: string) => Object.fromEntries(new URL(url, base).searchParams);

      let { result, requests: sent } = await call('get_books', {});
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(query(sent[0]), { offset: '0', count: '50' });

      ({ result, requests: sent } = await call('get_books', { offset: '10', count: '500' }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(query(sent[0]), { offset: '10', count: '500' });

      ({ result, requests: sent } = await call('get_chapters', { book_id: '3', count: 1 }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(query(sent[0]), { offset: '0', count: '1', 'filter[book_id]': '3' });

      ({ result, requests: sent } = await call('get_chapters', {}));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(query(sent[0]), { offset: '0', count: '50' });

      ({ result, requests: sent } = await call('get_pages', { book_id: 2, chapter_id: '4' }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(query(sent[0]), { offset: '0', count: '50', 'filter[book_id]': '2', 'filter[chapter_id]': '4' });

      ({ result, requests: sent } = await call('get_page', { id: '1', offset: '2', limit: 2 }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      const page = JSON.parse((result.content as any)[0].text);
      assert.equal(page.content, 'dy');
      assert.equal(page.content_offset, 2);
    });

    // BookStack resolves author filters by user slug and skips them when nothing
    // matches, negated or not, so a numeric ID is refused in both forms.
    await t.test('numeric author filters are refused in plain and negated form', async () => {
      const refused: Array<[string, string, string]> = [
        ['search_content', 'runbook {created_by:5}', '{created_by:5}'],
        ['search_content', 'runbook -{created_by:5}', '-{created_by:5}'],
        ['search_content', '-{owned_by:12} runbook', '-{owned_by:12}'],
        ['search_pages', 'runbook {updated_by:7}', '{updated_by:7}'],
        ['search_pages', 'runbook -{updated_by:7}', '-{updated_by:7}'],
        // BookStack trims the value, so spaces around a numeric ID still miss every slug.
        ['search_content', 'runbook {created_by: 5}', '{created_by: 5}'],
        ['search_pages', 'runbook -{owned_by: 12 }', '-{owned_by: 12 }'],
        // BookStack finds the handler with Str::camel and method_exists, which ignore
        // case, '-', '_' and spaces in the name, so these still run the user filter.
        ['search_content', 'runbook {CREATED_BY:5}', '{CREATED_BY:5}'],
        ['search_pages', 'runbook { created_by:5}', '{ created_by:5}'],
        ['search_content', 'runbook {updated_by :7}', '{updated_by :7}'],
        ['search_content', 'runbook -{Owned-By:12}', '-{Owned-By:12}'],
        ['search_pages', 'runbook {updatedBy:7}', '{updatedBy:7}']
      ];
      for (const [name, searchQuery, filter] of refused) {
        const { result, requests: sent } = await call(name, { query: searchQuery });
        assert.equal(result.isError, true, `${name} ${searchQuery} must be refused`);
        const text = (result.content as any)[0].text as string;
        assert.ok(text.includes(`Search filter ${filter} takes a user slug or 'me'`), text);
        assert.deepEqual(sent, [], `${name} ${searchQuery} must not call BookStack`);
      }

      for (const searchQuery of ['runbook {created_by:me}', 'runbook -{created_by:jane-doe} -{owned_by:me}',
        'runbook {updated_by: jane-doe}', 'runbook {CREATED_BY:jane-doe}', 'runbook {in_name:5}']) {
        const { result, requests: sent } = await call('search_content', { query: searchQuery });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.equal(new URL(sent[0], base).searchParams.get('query'), searchQuery);
      }
    });

    // BookStack has no '!' negation: {!created_by:X} names no filter handler, so
    // BookStack ignores it and the search runs unfiltered, whatever X is.
    await t.test("author filters negated with '!' are refused", async () => {
      const refused: Array<[string, string, string, string]> = [
        ['search_content', 'runbook {!created_by:jane-doe}', '{!created_by:jane-doe}', 'created_by'],
        ['search_pages', 'runbook {!updated_by:me}', '{!updated_by:me}', 'updated_by'],
        ['search_content', 'runbook {!owned_by:12}', '{!owned_by:12}', 'owned_by'],
        ['search_content', 'runbook -{ !OWNED_BY:me}', '-{ !OWNED_BY:me}', 'owned_by']
      ];
      for (const [name, searchQuery, filter, canonical] of refused) {
        const { result, requests: sent } = await call(name, { query: searchQuery });
        assert.equal(result.isError, true, `${name} ${searchQuery} must be refused`);
        const text = (result.content as any)[0].text as string;
        assert.ok(text.includes(`Search filter ${filter} has no effect`), text);
        assert.ok(text.includes(`-{${canonical}:...}`), text);
        assert.deepEqual(sent, [], `${name} ${searchQuery} must not call BookStack`);
      }

      const { result, requests: sent } = await call('search_content', { query: 'runbook {!is_template}' });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.equal(new URL(sent[0], base).searchParams.get('query'), 'runbook {!is_template}');
    });
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
