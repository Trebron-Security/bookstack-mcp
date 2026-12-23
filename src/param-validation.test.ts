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
  /** Method, path and JSON body of each request that was not a GET. */
  const writes: Array<{ method: string; url: string; body: unknown }> = [];
  const api = createServer((req, res) => {
    requests.push(req.url!);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.method !== 'GET') writes.push({ method: req.method!, url: req.url!, body: body ? JSON.parse(body) : undefined });
      res.setHeader('Content-Type', 'application/json');
      const id = /\/(\d+)(?:\?|$)/.exec(req.url!)?.[1];
      res.end(JSON.stringify(id
        ? { id: Number(id), book_id: 1, slug: `item-${id}`, name: `Item ${id}`, markdown: 'Body', html: '<p>Body</p>' }
        : { data: [], total: 0 }));
    });
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'param-validation', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't',
      BOOKSTACK_ENABLE_WRITE: 'true' },
    stderr: 'pipe'
  });
  /** The BookStack requests one tool call made. */
  const call = async (name: string, args: Record<string, unknown>) => {
    requests.length = 0;
    writes.length = 0;
    const result = await client.callTool({ name, arguments: args });
    return { result, requests: [...requests], writes: [...writes] };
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
        // The character limit is a whole number from 1 to 200,000.
        for (const limit of [2.5, '2.5', 0, 200_001]) invalid.push([name, { id: 1, limit }]);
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
        // PHP's trim() removes NUL too.
        ['search_content', 'runbook {created_by:5\0}', '{created_by:5\0}'],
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

    // BookStack skips an author filter with no value, and reads 'me' as the token's own
    // user only when the value is exactly 'me'; a padded or upper-case 'me' is looked up
    // as a slug. Either way the search would run unfiltered.
    await t.test("author filters with no value or a padded 'me' are refused", async () => {
      const refused: Array<[string, string, string, string]> = [
        ['search_content', 'runbook {created_by}', '{created_by}', 'names no user'],
        ['search_pages', 'runbook {updated_by:}', '{updated_by:}', 'names no user'],
        ['search_content', 'runbook -{owned_by: }', '-{owned_by: }', 'names no user'],
        ['search_content', 'runbook {created_by: me}', '{created_by: me}', "does not mean the token's own user"],
        ['search_pages', 'runbook -{updated_by:me }', '-{updated_by:me }', "does not mean the token's own user"],
        ['search_content', 'runbook {owned_by:ME}', '{owned_by:ME}', "does not mean the token's own user"],
        // PHP's trim() removes NUL too, so these are an empty slug and the slug 'me'.
        ['search_pages', 'runbook {created_by:\0}', '{created_by:\0}', 'names no user'],
        ['search_content', 'runbook {updated_by:\0me}', '{updated_by:\0me}', "does not mean the token's own user"]
      ];
      for (const [name, searchQuery, filter, reason] of refused) {
        const { result, requests: sent } = await call(name, { query: searchQuery });
        assert.equal(result.isError, true, `${name} ${searchQuery} must be refused`);
        const text = (result.content as any)[0].text as string;
        assert.ok(text.includes(`Search filter ${filter} ${reason}`), text);
        assert.deepEqual(sent, [], `${name} ${searchQuery} must not call BookStack`);
      }

      for (const searchQuery of ['runbook {created_by:me}', 'runbook -{owned_by:me}', 'runbook {updated_by:meg}']) {
        const { result, requests: sent } = await call('search_content', { query: searchQuery });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.equal(new URL(sent[0], base).searchParams.get('query'), searchQuery);
      }
    });

    // BookStack takes "exact phrases" out of the query first, then [tags], and only then
    // reads {filters}, so a filter written inside a phrase or a tag is searched as text.
    await t.test('author filters inside phrases and tags are left to BookStack', async () => {
      for (const searchQuery of [
        '"{created_by:5}"',
        'runbook -"{created_by:5}"',
        '"a \\"{owned_by:12}\\" b"',
        // A phrase runs over a line break.
        '"line one\n{created_by:5}"',
        '[{created_by:5}]',
        '[status={updated_by:7}] runbook'
      ]) {
        const { result, requests: sent } = await call('search_content', { query: searchQuery });
        assert.notEqual(result.isError, true, `${JSON.stringify(searchQuery)}: ${JSON.stringify(result)}`);
        assert.equal(new URL(sent[0], base).searchParams.get('query'), searchQuery);
      }

      for (const searchQuery of [
        // No closing quote, so no phrase.
        '"unclosed {created_by:5}',
        // A backslash before a line break escapes nothing and ends the phrase unclosed.
        '"a\\\n{created_by:5}"',
        // A tag ends at the line break, so the filter after it applies.
        '[a\n{created_by:5}]',
        '[a] {created_by:5}'
      ]) {
        const { result, requests: sent } = await call('search_content', { query: searchQuery });
        assert.equal(result.isError, true, `${JSON.stringify(searchQuery)} must be refused`);
        const text = (result.content as any)[0].text as string;
        assert.ok(text.includes("Search filter {created_by:5} takes a user slug or 'me'"), text);
        assert.deepEqual(sent, []);
      }
    });

    // A long run of '{', '[' or escaped '"' with nothing closing it holds no filter.
    // Looking for one at every opening character must not read the rest of the query each
    // time, which would take seconds here.
    await t.test('author filters are read in time in step with the query length', async () => {
      for (const run of ['{'.repeat(150_000), '['.repeat(150_000), '\\"'.repeat(75_000)]) {
        const started = performance.now();
        await call('search_content', { query: `runbook ${run}` });
        const elapsed = performance.now() - started;
        assert.ok(elapsed < 2000, `${run.slice(0, 2)}: took ${Math.round(elapsed)} ms`);
      }
      // A filter after such a run is still found. BookStack's filters and tags do not span
      // a line break, so it applies these, and a phrase with no closing quote is no phrase.
      for (const searchQuery of [`${'{'.repeat(1000)}\n{created_by:5}`, `${'['.repeat(1000)}\n{created_by:5}`,
        `${'\\"'.repeat(1000)} {created_by:5}`]) {
        const { result, requests: sent } = await call('search_content', { query: searchQuery });
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.deepEqual(sent, []);
      }
    });

    // BookStack reads a route ID with intval(), so update_book with id 2.5 would update
    // book 2. Write-tool IDs are whole numbers from 1, checked before any request.
    await t.test('fractional or out-of-range write-tool IDs are refused', async () => {
      const invalid: Array<[string, Record<string, unknown>]> = [];
      for (const id of [0, -1, 1.5, '2.5']) {
        for (const name of ['update_book', 'delete_book', 'update_chapter', 'delete_chapter', 'update_page',
          'delete_page', 'update_shelf', 'delete_shelf', 'update_attachment', 'delete_attachment',
          'update_comment', 'delete_comment']) {
          invalid.push([name, { id }]);
        }
        invalid.push(
          ['restore_deleted', { deletion_id: id }],
          ['permanently_delete', { deletion_id: id }],
          ['create_chapter', { book_id: id, name: 'Chapter' }],
          ['update_chapter', { id: 1, book_id: id }],
          ['create_page', { book_id: id, name: 'Page', markdown: 'Body' }],
          ['create_page', { book_id: 1, chapter_id: id, name: 'Page', markdown: 'Body' }],
          ['update_page', { id: 1, book_id: id }],
          ['create_shelf', { name: 'Shelf', books: [1, id] }],
          ['update_shelf', { id: 1, books: [id] }],
          ['create_attachment', { name: 'Link', uploaded_to: id, link: 'https://example.com/' }],
          ['update_attachment', { id: 1, uploaded_to: id }],
          ['create_comment', { page_id: id, html: '<p>Note</p>' }],
          ['create_comment', { page_id: 1, html: '<p>Note</p>', parent_id: id }]
        );
      }
      // update_page's chapter_id takes 0 (out of any chapter), but no other non-ID.
      for (const chapter_id of [-1, 1.5, '2.5']) invalid.push(['update_page', { id: 1, chapter_id }]);
      for (const [name, args] of invalid) {
        const { result, requests: sent } = await call(name, args);
        assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} must be refused`);
        assert.deepEqual(sent, [], `${name} ${JSON.stringify(args)} must not call BookStack`);
      }
    });

    await t.test('valid write-tool IDs are passed on unchanged', async () => {
      let { result, writes: sent } = await call('update_page', { id: '3', book_id: '2', chapter_id: 0, include_content: false });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      // chapter_id 0 is accepted and sent as a move to book_id's top level.
      assert.deepEqual(sent, [{ method: 'PUT', url: '/api/pages/3', body: { book_id: 2 } }]);

      ({ result, writes: sent } = await call('create_page', { book_id: 2, chapter_id: '4', name: 'Page', markdown: 'Body', include_content: false }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(sent, [{ method: 'POST', url: '/api/pages', body: { name: 'Page', book_id: 2, chapter_id: 4, markdown: 'Body' } }]);

      ({ result, writes: sent } = await call('update_shelf', { id: 5, books: ['1', 2] }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(sent, [{ method: 'PUT', url: '/api/shelves/5', body: { books: [1, 2] } }]);

      ({ result, writes: sent } = await call('delete_page', { id: '7' }));
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(sent, [{ method: 'DELETE', url: '/api/pages/7', body: undefined }]);
    });
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
