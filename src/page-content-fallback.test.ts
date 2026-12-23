import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// BookStack keeps no Markdown for pages written in the WYSIWYG editor, and its Markdown
// export needs the "Export Content" permission. Without that permission get_page used to
// return empty markdown, and create_page/update_page always echoed empty markdown for HTML
// pages, so callers took pages that have content for empty ones.
const RENDERED = '<h2 id="bkmrk-steps">Steps</h2>\n<p id="bkmrk-restart">Restart the service.</p>';
const RAW = '<h2 id="bkmrk-steps">Steps</h2><p id="bkmrk-restart">Restart the service.</p>';
const MARKDOWN = '# Steps\n\nRestart the service.';
const EXPORTED = '# Runbook\n\n## Steps\n\nRestart the service.';
const INCLUDE_RAW = '<p id="bkmrk-a">{{@7#bkmrk-x}}</p>';
const INCLUDE_RENDERED = '<p id="bkmrk-a"><span>Included text from page 7</span></p>';
const PAGING_NOTE = /restart at offset 0/;
const CONTENT_KEYS = ['content', 'content_offset', 'content_returned_chars', 'content_truncated', 'content_next_offset'];

type ExportMode = 'refused' | 'unauthorized' | 'empty' | 'error' | 'ok';

test('pages with content never come back empty in another format', async (t) => {
  const pages: Record<number, any> = {};
  const requests: { method: string; path: string }[] = [];
  let exportMode: ExportMode = 'refused';
  // Whether the API account may change a page's editor ("change editor" permission).
  let canChangeEditor = true;
  // Whether page create/update responses leave out raw_html, as no current BookStack does.
  let omitRawHtml = false;

  const basePage = (id: number, fields: Record<string, unknown>) => ({
    id, book_id: 2, chapter_id: 0, slug: `page-${id}`, name: 'Runbook', priority: 1, draft: false, template: false,
    revision_count: 3, updated_at: '2026-12-04T00:00:00.000000Z', created_at: '2026-12-01T00:00:00.000000Z',
    tags: [{ name: 'type', value: 'runbook', order: 0 }], ...fields
  });
  const seed = () => {
    pages[1] = basePage(1, { editor: 'wysiwyg', html: RENDERED, raw_html: RAW, markdown: '' });
    pages[2] = basePage(2, { editor: 'markdown', html: '<h1>Steps</h1><p>Restart the service.</p>', raw_html: '<h1>Steps</h1><p>Restart the service.</p>', markdown: MARKDOWN });
    pages[3] = basePage(3, { editor: 'wysiwyg', html: '', raw_html: '', markdown: '' });
    pages[4] = basePage(4, { editor: 'wysiwyg', html: '<p id="bkmrk-a"><img src="https://example.com/diagram.png" alt=""></p>', raw_html: '<p><img src="https://example.com/diagram.png" alt=""></p>', markdown: '' });
    // Rendering expands the include tag the stored HTML holds.
    pages[5] = basePage(5, { editor: 'wysiwyg', html: INCLUDE_RENDERED, raw_html: INCLUDE_RAW, markdown: '' });
    pages[6] = basePage(6, { editor: 'markdown', html: '', raw_html: '', markdown: '' });
  };
  seed();

  // What BookStack does with a page save, closely enough for these tests: a Markdown save
  // stores Markdown and renders it; an HTML save clears the Markdown. The editor follows
  // the source only when the account may change editors.
  const save = (page: any, body: any) => {
    if (typeof body.markdown === 'string' && body.markdown !== '') {
      page.markdown = body.markdown;
      page.raw_html = `<p>${body.markdown}</p>`;
      if (canChangeEditor) page.editor = 'markdown';
    } else if (typeof body.html === 'string') {
      page.markdown = '';
      page.raw_html = body.html;
      if (canChangeEditor) page.editor = 'wysiwyg';
    }
    if (typeof body.markdown === 'string' || typeof body.html === 'string') {
      page.html = page.raw_html.replace('<p>', '<p id="bkmrk-saved">');
    }
    if (body.name) page.name = body.name;
    page.revision_count++;
    return page;
  };

  const api = createServer(async (req, res) => {
    const path = req.url!.split('?')[0];
    requests.push({ method: req.method!, path });
    res.setHeader('Content-Type', 'application/json');
    const exportMatch = path.match(/^\/api\/pages\/(\d+)\/export\/(markdown|plaintext)$/);
    if (exportMatch) {
      if (exportMode === 'refused') {
        res.writeHead(403).end(JSON.stringify({ error: { code: 403, message: 'You do not have permission to access the requested page.' } }));
      } else if (exportMode === 'unauthorized') {
        res.writeHead(401).end(JSON.stringify({ error: { code: 401, message: 'No matching API token was found for the provided authorization token' } }));
      } else if (exportMode === 'error') {
        res.writeHead(500).end(JSON.stringify({ error: { code: 500, message: 'Server Error' } }));
      } else {
        res.setHeader('Content-Type', 'text/plain');
        res.end(exportMode === 'empty' ? '' : exportMatch[2] === 'markdown' ? EXPORTED : 'Runbook\n\nSteps\nRestart the service.');
      }
      return;
    }
    const pageMatch = path.match(/^\/api\/pages(?:\/(\d+))?$/);
    if (pageMatch && (req.method === 'POST' || req.method === 'PUT')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const id = pageMatch[1] ? Number(pageMatch[1]) : 10;
      if (!pageMatch[1]) {
        pages[id] = basePage(id, { editor: 'wysiwyg', html: '', raw_html: '', markdown: '', revision_count: 0, tags: body.tags ?? [] });
      }
      const saved = save(pages[id], body);
      res.end(JSON.stringify(omitRawHtml ? { ...saved, raw_html: undefined } : saved));
      return;
    }
    if (pageMatch?.[1] && req.method === 'GET') {
      res.end(JSON.stringify(pages[Number(pageMatch[1])]));
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-content-fallback', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test', BOOKSTACK_ENABLE_WRITE: 'true'
    },
    stderr: 'pipe'
  });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  const stderrLines = (pattern: RegExp) => stderr.split('\n').filter(line => pattern.test(line)).length;
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as any[])[0].text);
  };
  const exportCalls = () => requests.filter(r => r.path.includes('/export/'));

  try {
    await client.connect(transport);

    await t.test('markdown export refused: get_page returns the HTML with a note', async () => {
      exportMode = 'refused';
      requests.length = 0;
      const page = await call('get_page', { id: 1 });
      assert.deepEqual(exportCalls().map(r => r.path), ['/api/pages/1/export/markdown'], 'the export is still tried first');
      assert.equal(page.content_format, 'html');
      assert.equal(page.content, RENDERED);
      assert.equal(page.content_total_chars, RENDERED.length);
      assert.equal(page.content_truncated, false);
      assert.match(page.content_note, /no Markdown source/);
      assert.match(page.content_note, /refused/);
      assert.match(page.content_note, /Export Content permission/);
      // The substitute is the reader view (includes expanded, content filtered), so the note
      // says not to save it back and where the editable source is.
      assert.match(page.content_note, /rendered reader view, not the stored source/);
      assert.match(page.content_note, /read format raw and send that back as update_page\.html/);
      for (const field of ['html', 'markdown', 'raw_html', 'text']) assert.equal(field in page, false, field);

      // Every substitute carries that warning, whatever the cause, and get_page says so too.
      const withInclude = await call('get_page', { id: 5 });
      assert.equal(withInclude.content, INCLUDE_RENDERED);
      assert.match(withInclude.content_note, /read format raw/);
      const getPage = (await client.listTools()).tools.find(tool => tool.name === 'get_page');
      assert.match(getPage!.description!, /reader view; to edit the page, read format raw/);

      // Paging works on the HTML that is returned.
      const first = await call('get_page', { id: 1, limit: 10 });
      assert.equal(first.content_format, 'html');
      assert.equal(first.content, RENDERED.slice(0, 10));
      const rest = await call('get_page', { id: 1, offset: first.content_next_offset });
      assert.equal(first.content + rest.content, RENDERED);
    });

    await t.test('markdown export empty or failing: the HTML is returned, and the note says why', async () => {
      exportMode = 'empty';
      const empty = await call('get_page', { id: 1, format: 'markdown' });
      assert.equal(empty.content_format, 'html');
      assert.equal(empty.content, RENDERED);
      assert.match(empty.content_note, /returned nothing/);
      assert.doesNotMatch(empty.content_note, /permission/);
      assert.match(empty.content_note, /read format raw/);

      exportMode = 'error';
      const failed = await call('get_page', { id: 1 });
      assert.equal(failed.content_format, 'html');
      assert.equal(failed.content, RENDERED);
      assert.match(failed.content_note, /export failed/);
      assert.match(failed.content_note, /a later read may return Markdown/);
      assert.doesNotMatch(failed.content_note, /refused|permission/);

      // Only a 403 is the missing Export Content permission. A 401 after a page read that
      // worked is not, so it is reported as a failure rather than as that permission.
      exportMode = 'unauthorized';
      const unauthorized = await call('get_page', { id: 1 });
      assert.equal(unauthorized.content_format, 'html');
      assert.match(unauthorized.content_note, /export failed/);
      assert.doesNotMatch(unauthorized.content_note, /refused|Export Content/);
    });

    await t.test('markdown export available: HTML pages still read as Markdown', async () => {
      exportMode = 'ok';
      const page = await call('get_page', { id: 1 });
      assert.equal(page.content_format, 'markdown');
      assert.equal(page.content, EXPORTED);
      assert.equal('content_note' in page, false);
    });

    await t.test('a Markdown-editor page holding only HTML says its Markdown is an export', async () => {
      // Saved as HTML by an account that cannot change editors: the editor is still
      // "markdown", but BookStack cleared the Markdown, so a Markdown read is the export.
      pages[8] = basePage(8, { editor: 'markdown', html: RENDERED, raw_html: RAW, markdown: '' });
      exportMode = 'ok';
      const page = await call('get_page', { id: 8 });
      assert.equal(page.content_format, 'markdown');
      assert.equal(page.content, EXPORTED);
      assert.match(page.content_note, /no stored Markdown/);
      assert.match(page.content_note, /export of its HTML/);
      assert.match(page.content_note, /would replace the stored HTML/);
      const meta = await call('get_page', { id: 8, include_content: false });
      assert.equal(meta.content_note, page.content_note);

      // Pages whose editor already says so, or that have no HTML to lose, get no note.
      const wysiwyg = await call('get_page', { id: 1 });
      assert.equal(wysiwyg.content_format, 'markdown');
      assert.equal('content_note' in wysiwyg, false);
      const emptyMarkdown = await call('get_page', { id: 6 });
      assert.equal('content_note' in emptyMarkdown, false);

      // Without the export the HTML substitute and its own note apply, as on WYSIWYG pages.
      exportMode = 'refused';
      const substituted = await call('get_page', { id: 8 });
      assert.equal(substituted.content_format, 'html');
      assert.match(substituted.content_note, /no Markdown source/);
      assert.doesNotMatch(substituted.content_note, /export of its HTML/);

      // The format description agrees with the note: such a page is edited through raw, not markdown.
      const tools = (await client.listTools()).tools;
      const formatDescription = (tools.find(tool => tool.name === 'get_page')?.inputSchema.properties as any)?.format?.description;
      assert.match(formatDescription, /Markdown page with no stored Markdown holds only HTML.*read 'raw' and send it back as update_page\.html instead/);
    });

    await t.test('Markdown pages are unchanged and never call the export', async () => {
      exportMode = 'refused';
      requests.length = 0;
      const page = await call('get_page', { id: 2 });
      assert.equal(page.content_format, 'markdown');
      assert.equal(page.content, MARKDOWN);
      assert.equal(page.content_total_chars, MARKDOWN.length);
      assert.equal('content_note' in page, false);
      assert.deepEqual(exportCalls(), []);
    });

    await t.test('an empty page stays empty, without a note', async () => {
      exportMode = 'refused';
      const page = await call('get_page', { id: 3 });
      assert.equal(page.content_format, 'markdown');
      assert.equal(page.content, '');
      assert.equal(page.content_total_chars, 0);
      assert.equal('content_note' in page, false);
    });

    await t.test('format text on a page with no text returns its HTML', async () => {
      exportMode = 'refused';
      const page = await call('get_page', { id: 4, format: 'text' });
      assert.equal(page.content_format, 'html');
      assert.equal(page.content, pages[4].html);
      assert.match(page.content_note, /no plain text/);
      assert.match(page.content_note, /read format raw/);

      // A page with text is unchanged.
      const text = await call('get_page', { id: 1, format: 'text' });
      assert.equal(text.content_format, 'text');
      assert.match(text.content, /^Steps\s+Restart the service\.$/);
    });

    await t.test('html and raw formats are never substituted', async () => {
      exportMode = 'refused';
      requests.length = 0;
      const html = await call('get_page', { id: 3, format: 'html' });
      assert.equal(html.content_format, 'html');
      assert.equal(html.content, '');
      const raw = await call('get_page', { id: 1, format: 'raw' });
      assert.equal(raw.content_format, 'raw');
      assert.equal(raw.content, RAW);
      assert.equal('content_note' in raw, false);
      assert.deepEqual(exportCalls(), []);
    });

    await t.test('a paged read that changes format part way says to restart, and the formats show it', async () => {
      seed();
      // The export works for the first chunk and fails for the second.
      exportMode = 'ok';
      const first = await call('get_page', { id: 1, limit: 20 });
      assert.equal(first.content_format, 'markdown');
      assert.equal(first.content, EXPORTED.slice(0, 20));
      assert.equal(first.content_total_chars, EXPORTED.length);
      assert.equal(first.content_next_offset, 20);

      exportMode = 'error';
      const second = await call('get_page', { id: 1, offset: first.content_next_offset, limit: 20 });
      assert.equal(second.content_format, 'html', 'each call decides the format again');
      assert.equal(second.content_total_chars, RENDERED.length);
      assert.equal(second.content, RENDERED.slice(20, 40));
      assert.match(second.content_note, /export failed/);
      assert.match(second.content_note, PAGING_NOTE, 'a substituted later chunk says to restart');

      // Restarting reads the substitute from the start; the first chunk carries no restart advice.
      const restarted = await call('get_page', { id: 1, limit: 20 });
      assert.equal(restarted.content_format, 'html');
      assert.equal(restarted.content, RENDERED.slice(0, 20));
      assert.doesNotMatch(restarted.content_note, PAGING_NOTE);

      // The reverse switch, HTML then Markdown, has no note; content_format and
      // content_total_chars differ from the first chunk's, which is what callers compare.
      exportMode = 'ok';
      const back = await call('get_page', { id: 1, offset: restarted.content_next_offset, limit: 20 });
      assert.equal(back.content_format, 'markdown');
      assert.notEqual(back.content_total_chars, restarted.content_total_chars);
      assert.equal('content_note' in back, false);

      // The offset description tells callers to compare chunks and restart.
      const tools = (await client.listTools()).tools;
      const offsetDescription = (tools.find(tool => tool.name === 'get_page')?.inputSchema.properties as any)?.offset?.description;
      assert.match(offsetDescription, /content_format or content_total_chars differs/);
      assert.match(offsetDescription, PAGING_NOTE);
    });

    await t.test('include_content: false returns metadata and the content size only', async () => {
      const tools = (await client.listTools()).tools;
      assert.equal((tools.find(tool => tool.name === 'get_page')?.inputSchema.properties as any)?.include_content?.type, 'boolean');

      exportMode = 'refused';
      const meta = await call('get_page', { id: 1, include_content: false, limit: 1, offset: 5 });
      for (const key of CONTENT_KEYS) assert.equal(key in meta, false, key);
      assert.equal(meta.revision_count, 3);
      assert.equal(meta.editor, 'wysiwyg');
      assert.equal(meta.updated_at, '2026-12-04T00:00:00.000000Z');
      assert.deepEqual(meta.tags, [{ name: 'type', value: 'runbook', order: 0 }]);
      assert.equal(meta.url, `http://127.0.0.1:${port}/books/book/page/page-1`);
      assert.ok(meta.word_count > 0);
      // The size and format match what a full read of the same format would return.
      const full = await call('get_page', { id: 1 });
      assert.equal(meta.content_format, full.content_format);
      assert.equal(meta.content_total_chars, full.content_total_chars);
      assert.equal(meta.content_note, full.content_note);

      for (const format of ['markdown', 'raw'] as const) {
        const metaOf = await call('get_page', { id: 2, format, include_content: false });
        const fullOf = await call('get_page', { id: 2, format });
        assert.equal(metaOf.content_format, format);
        assert.equal(metaOf.content_total_chars, fullOf.content_total_chars);
        assert.equal('content' in metaOf, false);
      }

      exportMode = 'ok';
      const exported = await call('get_page', { id: 1, include_content: false });
      assert.equal(exported.content_format, 'markdown');
      assert.equal(exported.content_total_chars, EXPORTED.length);

      // true is the same as omitting the option.
      assert.deepEqual(await call('get_page', { id: 2, include_content: true }), await call('get_page', { id: 2 }));
      const invalid = await client.callTool({ name: 'get_page', arguments: { id: 1, include_content: 'no' } });
      assert.equal(invalid.isError, true);

      // get_book's spelling, include_contents, is the same option here; without it the key
      // would be dropped silently and the whole body returned.
      assert.equal((tools.find(tool => tool.name === 'get_page')?.inputSchema.properties as any)?.include_contents?.type, 'boolean');
      assert.deepEqual(await call('get_page', { id: 2, include_contents: false }), await call('get_page', { id: 2, include_content: false }));
      assert.deepEqual(await call('get_page', { id: 2, include_contents: true }), await call('get_page', { id: 2 }));
      const conflicting = await client.callTool({ name: 'get_page', arguments: { id: 2, include_content: true, include_contents: false } });
      assert.equal(conflicting.isError, true);
      assert.match((conflicting.content as any[])[0].text, /different values/);
    });

    await t.test('write echoes return the stored source: raw for HTML pages, markdown for Markdown pages', async () => {
      seed();
      canChangeEditor = true;
      exportMode = 'refused';
      requests.length = 0;

      const created = await call('create_page', { name: 'Runbook', book_id: 2, html: '<p>Restart the service.</p>' });
      assert.equal(created.content_format, 'raw');
      assert.equal(created.content, '<p>Restart the service.</p>', 'the stored HTML, not the rendered page');
      assert.equal(created.content_total_chars, created.content.length);
      assert.equal('content_note' in created, false, 'raw is the page\'s own source, not a substitute');
      for (const field of ['html', 'markdown', 'raw_html', 'text']) assert.equal(field in created, false, field);

      const updated = await call('update_page', { id: 1, html: '<p>Check the health endpoint.</p>', changelog: 'Add check' });
      assert.equal(updated.content_format, 'raw');
      assert.equal(updated.content, '<p>Check the health endpoint.</p>');
      assert.equal(updated.revision_count, 4);

      // A name-only update of an HTML page echoes its stored HTML too.
      const renamed = await call('update_page', { id: 1, name: 'Renamed' });
      assert.equal(renamed.content_format, 'raw');
      assert.equal(renamed.content, '<p>Check the health endpoint.</p>');

      // The echo keeps an include tag as stored, so it is safe to edit and save back; the
      // rendered HTML would have replaced the tag with a static copy of the included text.
      const withInclude = await call('update_page', { id: 5, name: 'Includes' });
      assert.equal(withInclude.content_format, 'raw');
      assert.equal(withInclude.content, INCLUDE_RAW);
      assert.equal('content_note' in withInclude, false);

      // Empty pages stay empty in their own editor's format.
      const emptyHtml = await call('update_page', { id: 3, name: 'Empty' });
      assert.equal(emptyHtml.content_format, 'raw');
      assert.equal(emptyHtml.content, '');
      const emptyMarkdown = await call('update_page', { id: 6, name: 'Empty' });
      assert.equal(emptyMarkdown.content_format, 'markdown');
      assert.equal(emptyMarkdown.content, '');
      assert.equal('content_note' in emptyMarkdown, false);

      const markdown = await call('update_page', { id: 2, markdown: 'Restart twice.' });
      assert.equal(markdown.content_format, 'markdown');
      assert.equal(markdown.content, 'Restart twice.');
      assert.deepEqual(exportCalls(), [], 'write echoes never call the export');

      // Saved as Markdown by an account that cannot change editors: the editor stays
      // "wysiwyg", but the source is Markdown, so that is what is echoed.
      canChangeEditor = false;
      const lockedMarkdown = await call('update_page', { id: 1, markdown: 'Now Markdown.' });
      assert.equal(lockedMarkdown.editor, 'wysiwyg');
      assert.equal(lockedMarkdown.content_format, 'markdown');
      assert.equal(lockedMarkdown.content, 'Now Markdown.');

      // Saved as HTML by such an account: the editor stays "markdown", BookStack clears the
      // Markdown, and the stored HTML is echoed with a note rather than empty Markdown.
      const lockedHtml = await call('update_page', { id: 2, html: '<p>Now HTML.</p>' });
      assert.equal(lockedHtml.editor, 'markdown');
      assert.equal(lockedHtml.content_format, 'raw');
      assert.equal(lockedHtml.content, '<p>Now HTML.</p>');
      assert.match(lockedHtml.content_note, /no Markdown source/);
      assert.match(lockedHtml.content_note, /stored editor HTML/);
      assert.doesNotMatch(lockedHtml.content_note, /export/);
      canChangeEditor = true;

      // A response without raw_html falls back to the rendered HTML, with a note saying it is
      // not the source to save back.
      omitRawHtml = true;
      const noRaw = await call('update_page', { id: 5, name: 'No raw' });
      assert.equal(noRaw.content_format, 'html');
      assert.equal(noRaw.content, INCLUDE_RENDERED);
      assert.match(noRaw.content_note, /did not return this page's stored editor HTML/);
      assert.match(noRaw.content_note, /not the stored source/);
      omitRawHtml = false;

      // Short receipts are unchanged.
      const receipt = await call('update_page', { id: 1, html: '<p>Receipt.</p>', include_content: false });
      assert.equal('content' in receipt, false);
      assert.equal('content_format' in receipt, false);
      assert.equal('content_note' in receipt, false);
    });

    await t.test('an export refusal is logged once, other export failures on every read', async () => {
      // A page no other test reads, so its log lines are this test's own.
      pages[7] = basePage(7, { editor: 'wysiwyg', html: RENDERED, raw_html: RAW, markdown: '' });
      exportMode = 'refused';
      for (let i = 0; i < 3; i++) await call('get_page', { id: 7 });
      await call('get_page', { id: 7, format: 'text' });
      await call('get_page', { id: 7, include_content: false });

      exportMode = 'error';
      await call('get_page', { id: 7 });
      await call('get_page', { id: 7 });
      // The server writes stderr in order, so once both failures are in, every earlier line is.
      const failures = /Markdown export fallback failed for page 7/;
      for (let waited = 0; stderrLines(failures) < 2 && waited < 5000; waited += 20) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(stderrLines(failures), 2, 'each failure is logged');
      // Earlier tests were refused too; the whole process logged the refusal once.
      assert.equal(stderrLines(/refused a page export \(HTTP 403\)/), 1);
      assert.equal(stderrLines(/Export Content/), 1);
      assert.equal(stderrLines(/status: 403/), 0, 'refusals are not logged per read');
    });

    await t.test('the page resource is labelled HTML when HTML is returned', async () => {
      seed();
      exportMode = 'refused';
      const html = await client.readResource({ uri: 'bookstack://page/1' });
      assert.equal(html.contents[0].mimeType, 'text/html');
      assert.equal((html.contents[0] as any).text, RENDERED);
      const htmlMeta = JSON.parse((html.contents[1] as any).text);
      assert.equal(htmlMeta.content_format, 'html');
      assert.match(htmlMeta.content_note, /Export Content/);

      const markdown = await client.readResource({ uri: 'bookstack://page/2' });
      assert.equal(markdown.contents[0].mimeType, 'text/markdown');
      assert.equal((markdown.contents[0] as any).text, MARKDOWN);
      assert.equal('content_note' in JSON.parse((markdown.contents[1] as any).text), false);
    });
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
