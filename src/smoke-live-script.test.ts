import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, IncomingMessage, Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs scripts/smoke-live.mjs (which starts this server over stdio) against a mock
// BookStack, so the live smoke test is known to work before anyone points it at a
// real wiki. The container build copies only src/, so there the test is skipped.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repoRoot, 'scripts', 'smoke-live.mjs');
const skip = existsSync(script) ? false : 'scripts/ is not part of this build';

const BOOK_ID = 7;
const SECRET = 'example-smoke-token-secret';
const PRIVATE_BODY = 'Existing page body that must never be printed';

interface MockOptions {
  bookStatus?: number;
  failAttachmentDelete?: boolean;
  /** Every /api/comments route answers 404, as on BookStack before v25.11. */
  noComments?: boolean;
  /** Comments can be listed and read, but POST /api/comments answers 404. */
  noCommentCreate?: boolean;
  wrongBook?: boolean;
  /** A PUT that sends tags saves none, so the page loses its run tag. */
  dropTagsOnUpdate?: boolean;
  /** The Markdown export answers with this status, as for an API role without Export Content. */
  markdownExportStatus?: number;
  /** The create responses name this existing item instead of the one just created. */
  pageReceiptId?: number;
  attachmentReceiptId?: number;
  commentReceiptId?: number;
}

const EXISTING_ATTACHMENT = 55;
const EXISTING_COMMENT = 56;

/** A small stateful BookStack: pages, attachments and comments in memory. */
function mockBookStack(options: MockOptions = {}) {
  let nextId = 100;
  let clock = 0;
  const stamp = () => `2026-12-01T00:00:${String(clock++).padStart(2, '0')}.000000Z`;
  const pages = new Map<number, Record<string, any>>([[11, {
    id: 11, book_id: BOOK_ID, chapter_id: 0, name: 'Existing page', slug: 'existing-page', editor: 'wysiwyg',
    raw_html: `<p id="bkmrk-a">${PRIVATE_BODY}</p>`, html: `<p id="bkmrk-a">${PRIVATE_BODY}</p>`, markdown: '',
    revision_count: 4, updated_at: stamp(), tags: [], draft: false, priority: 0
  }]]);
  // Existing content on the existing page: the script must never change or delete it.
  const attachments = new Map<number, Record<string, any>>([[EXISTING_ATTACHMENT, {
    id: EXISTING_ATTACHMENT, name: 'Existing attachment', uploaded_to: 11, external: true, extension: ''
  }]]);
  const comments = new Map<number, Record<string, any>>([[EXISTING_COMMENT, {
    id: EXISTING_COMMENT, commentable_id: 11, commentable_type: 'page', html: '<p>Existing comment</p>'
  }]]);
  const writes: string[] = [];
  const searches: string[] = [];
  const strip = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const readJson = async (req: IncomingMessage) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://mock');
    const path = url.pathname;
    const method = req.method!;
    const json = (status: number, body?: unknown) => {
      if (body === undefined) { res.writeHead(status).end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    const text = (body: string) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end(body);
    if (method !== 'GET') writes.push(`${method} ${path}`);

    if (method === 'GET' && path === '/api/books') {
      return json(200, { data: [{ id: BOOK_ID, slug: 'smoke-sandbox', name: 'Smoke Sandbox' }], total: 1 });
    }
    const bookMatch = path.match(/^\/api\/books\/(\d+)$/);
    if (method === 'GET' && bookMatch) {
      if (Number(bookMatch[1]) !== BOOK_ID) return json(404, { error: { message: 'Not found' } });
      if (options.bookStatus) return json(options.bookStatus, { error: { message: 'Refused' } });
      return json(200, { id: BOOK_ID, slug: 'smoke-sandbox', name: 'Smoke Sandbox', description: '', contents: [] });
    }
    if (method === 'GET' && path === '/api/search') {
      searches.push(url.searchParams.get('query') ?? '');
      return json(200, { data: [{ type: 'book', id: BOOK_ID, name: 'Smoke Sandbox', slug: 'smoke-sandbox' }], total: 1 });
    }

    if (path === '/api/pages') {
      if (method === 'POST') {
        const body = await readJson(req);
        const id = nextId++;
        pages.set(id, {
          id, book_id: options.wrongBook ? body.book_id + 1 : body.book_id, chapter_id: 0, name: body.name, slug: `page-${id}`, editor: 'wysiwyg',
          raw_html: body.html, html: body.html, markdown: '', revision_count: 1, updated_at: stamp(),
          tags: body.tags ?? [], draft: false, priority: 0
        });
        return json(200, pages.get(options.pageReceiptId ?? id));
      }
      const bookId = Number(url.searchParams.get('filter[book_id]'));
      const data = [...pages.values()].filter(page => page.book_id === bookId)
        .map(({ html: _h, raw_html: _r, markdown: _m, ...meta }) => meta);
      return json(200, { data, total: data.length });
    }
    const pageMatch = path.match(/^\/api\/pages\/(\d+)(\/export\/(markdown|plaintext))?$/);
    if (pageMatch) {
      const id = Number(pageMatch[1]);
      const page = pages.get(id);
      if (!page) return json(404, { error: { message: 'Not found' } });
      if (pageMatch[3] === 'markdown') {
        if (options.markdownExportStatus) return json(options.markdownExportStatus, { error: { message: 'Refused' } });
        return text(strip(page.html));
      }
      if (pageMatch[3] === 'plaintext') return text(`${page.name}\n\n${strip(page.html)}`);
      if (method === 'DELETE') { pages.delete(id); return json(204); }
      if (method === 'PUT') {
        const body = await readJson(req);
        if (typeof body.html === 'string') Object.assign(page, { raw_html: body.html, html: body.html, markdown: '' });
        if (Array.isArray(body.tags)) page.tags = options.dropTagsOnUpdate ? [] : body.tags;
        page.revision_count += 1;
        page.updated_at = stamp();
      }
      return json(200, page);
    }

    if (path === '/api/attachments') {
      if (method === 'POST') {
        const body = await readJson(req);
        const id = nextId++;
        attachments.set(id, { id, name: body.name, uploaded_to: body.uploaded_to, external: true, extension: '' });
        return json(200, attachments.get(options.attachmentReceiptId ?? id));
      }
      const pageId = Number(url.searchParams.get('filter[uploaded_to]'));
      const data = [...attachments.values()].filter(item => item.uploaded_to === pageId);
      return json(200, { data, total: data.length });
    }
    const attachmentMatch = path.match(/^\/api\/attachments\/(\d+)$/);
    if (method === 'DELETE' && attachmentMatch) {
      if (options.failAttachmentDelete) return json(500, { error: { message: 'Server error' } });
      attachments.delete(Number(attachmentMatch[1]));
      return json(204);
    }

    if (path === '/api/comments') {
      if (options.noComments) return json(404, { error: { message: 'Not found' } });
      if (method === 'POST') {
        if (options.noCommentCreate) return json(404, { error: { message: 'Not found' } });
        const body = await readJson(req);
        const id = nextId++;
        comments.set(id, { id, commentable_id: body.page_id, commentable_type: 'page', html: body.html });
        return json(200, comments.get(options.commentReceiptId ?? id));
      }
      // Like BookStack, the listing leaves out each comment's html.
      const pageId = Number(url.searchParams.get('filter[commentable_id]'));
      const data = [...comments.values()].filter(item => item.commentable_id === pageId)
        .map(({ html: _h, ...meta }) => meta);
      return json(200, { data, total: data.length });
    }
    const commentMatch = path.match(/^\/api\/comments\/(\d+)$/);
    if (commentMatch) {
      if (options.noComments) return json(404, { error: { message: 'Not found' } });
      const id = Number(commentMatch[1]);
      if (!comments.has(id)) return json(404, { error: { message: 'Not found' } });
      if (method === 'DELETE') { comments.delete(id); return json(204); }
      return json(200, comments.get(id));
    }

    json(404, { error: { message: 'Not found' } });
  });

  return {
    pages, attachments, comments, writes, searches,
    listen: () => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as any).port}`))),
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

/** Runs the script with only the given BookStack/MCP/SMOKE variables set. */
function runScript(vars: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && !/^(BOOKSTACK_|MCP_|OAUTH_|SMOKE_|REDIS_)/.test(name)) env[name] = value;
  }
  const child = spawn(process.execPath, [script], { cwd: repoRoot, env: { ...env, ...vars }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
}

const rowStatus = (stdout: string, check: string) =>
  stdout.split(/\r?\n/).find(line => line.slice(7).startsWith(`${check} `))?.slice(0, 7).trim();

test('the smoke test refuses to start without the environment it needs', { skip }, async () => {
  const missing = await runScript({});
  assert.equal(missing.code, 2);
  for (const name of ['BOOKSTACK_BASE_URL', 'BOOKSTACK_TOKEN_ID', 'BOOKSTACK_TOKEN_SECRET', 'SMOKE_BOOK_ID']) {
    assert.match(missing.stderr, new RegExp(`${name} is not set`));
  }
  assert.match(missing.stderr, /CONTRIBUTING\.md/);
  assert.doesNotMatch(missing.stdout, /tools\/list/, 'the server must not be started');

  const invalid = await runScript({
    BOOKSTACK_BASE_URL: 'http://127.0.0.1:9', BOOKSTACK_TOKEN_ID: 'example-id', BOOKSTACK_TOKEN_SECRET: SECRET,
    SMOKE_BOOK_ID: '0', SMOKE_WRITE: '1'
  });
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /SMOKE_BOOK_ID must be a positive whole number/);
  assert.match(invalid.stderr, /SMOKE_WRITE=1 needs BOOKSTACK_ENABLE_WRITE=true/);
  assert.ok(!invalid.stderr.includes(SECRET) && !invalid.stdout.includes(SECRET));
});

test('read checks pass without writing, printing neither tokens nor page bodies', { skip }, async () => {
  const mock = mockBookStack();
  const base = await mock.listen();
  try {
    const run = await runScript({
      BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 'example-id', BOOKSTACK_TOKEN_SECRET: SECRET,
      SMOKE_BOOK_ID: String(BOOK_ID)
    });
    assert.equal(run.code, 0, run.stdout + run.stderr);
    for (const check of ['tools/list', 'get_book', 'get_pages', 'search_content', 'get_page raw', 'get_page html', 'get_page markdown', 'get_page text']) {
      assert.equal(rowStatus(run.stdout, check), 'PASS', `${check}\n${run.stdout}`);
    }
    assert.equal(rowStatus(run.stdout, 'write checks'), 'SKIP');
    assert.match(run.stdout, /write tools not listed/);
    assert.deepEqual(mock.writes, []);
    assert.deepEqual(mock.searches, ['{type:book} Smoke Sandbox']);
    const output = run.stdout + run.stderr;
    assert.ok(!output.includes(SECRET), 'token secret printed');
    assert.ok(!output.includes(PRIVATE_BODY), 'page body printed');
  } finally {
    await mock.close();
  }
});

const writeRun = (base: string) => runScript({
  BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 'example-id', BOOKSTACK_TOKEN_SECRET: SECRET,
  BOOKSTACK_ENABLE_WRITE: 'true', SMOKE_BOOK_ID: String(BOOK_ID), SMOKE_WRITE: '1'
});

/** The existing page, its attachment and its comment were neither changed nor deleted. */
function assertExistingUntouched(mock: ReturnType<typeof mockBookStack>, stdout: string) {
  const page = mock.pages.get(11);
  assert.ok(page, `existing page deleted\n${stdout}`);
  assert.equal(page.revision_count, 4, stdout);
  assert.deepEqual(page.tags, [], stdout);
  assert.ok(mock.attachments.has(EXISTING_ATTACHMENT), `existing attachment deleted\n${stdout}`);
  assert.ok(mock.comments.has(EXISTING_COMMENT), `existing comment deleted\n${stdout}`);
  const existing = new RegExp(`/api/(pages/11|attachments/${EXISTING_ATTACHMENT}|comments/${EXISTING_COMMENT})$`);
  assert.deepEqual(mock.writes.filter(write => existing.test(write)), [], stdout);
}

test('write checks create, verify and delete only their own content', { skip }, async () => {
  const mock = mockBookStack();
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /^(FAIL|SKIP) /m, run.stdout);
    for (const check of ['create_page', 'read back raw', 'read back html', 'read back markdown', 'read back text',
      'replace_in_page', 'update_page tags', 'create_attachment', 'create_comment',
      'delete_comment', 'delete_attachment', 'delete_page']) {
      assert.equal(rowStatus(run.stdout, check), 'PASS', `${check}\n${run.stdout}`);
    }
    // Everything created was deleted; existing content was neither changed nor deleted.
    assert.deepEqual([...mock.pages.keys()], [11]);
    assert.deepEqual([...mock.attachments.keys()], [EXISTING_ATTACHMENT]);
    assert.deepEqual([...mock.comments.keys()], [EXISTING_COMMENT]);
    assertExistingUntouched(mock, run.stdout);
    assert.ok(!(run.stdout + run.stderr).includes(SECRET));
  } finally {
    await mock.close();
  }
});

test('Markdown answered with HTML for want of Export Content is skipped with the server note, not failed', { skip }, async () => {
  const mock = mockBookStack({ markdownExportStatus: 403 });
  const base = await mock.listen();
  try {
    const read = await runScript({
      BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 'example-id', BOOKSTACK_TOKEN_SECRET: SECRET,
      SMOKE_BOOK_ID: String(BOOK_ID)
    });
    assert.equal(read.code, 0, read.stdout + read.stderr);
    assert.equal(rowStatus(read.stdout, 'get_page markdown'), 'SKIP', read.stdout);
    for (const check of ['get_page raw', 'get_page html', 'get_page text']) {
      assert.equal(rowStatus(read.stdout, check), 'PASS', `${check}\n${read.stdout}`);
    }
    // The row says what happened; the server's content_note, on the next line, says why.
    const lines = read.stdout.split(/\r?\n/);
    const row = lines.findIndex(line => line.slice(7).startsWith('get_page markdown '));
    assert.match(lines[row], /markdown not checked: get_page returned the page's HTML/);
    assert.match(lines[row + 1], /^\s+This page has no Markdown source.*Export Content/);
    assert.match(read.stdout, /0 failed/);
    assert.ok(!(read.stdout + read.stderr).includes(PRIVATE_BODY), 'page body printed');

    const write = await writeRun(base);
    assert.equal(write.code, 0, write.stdout + write.stderr);
    assert.equal(rowStatus(write.stdout, 'read back markdown'), 'SKIP', write.stdout);
    for (const check of ['create_page', 'read back raw', 'read back html', 'read back text', 'replace_in_page', 'delete_page']) {
      assert.equal(rowStatus(write.stdout, check), 'PASS', `${check}\n${write.stdout}`);
    }
    assert.deepEqual([...mock.pages.keys()], [11]);
  } finally {
    await mock.close();
  }
});

test('a failed cleanup fails the run and names what was left; missing comments are skipped', { skip }, async () => {
  const mock = mockBookStack({ failAttachmentDelete: true, noComments: true });
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'create_comment'), 'SKIP');
    assert.match(run.stdout, /get_comments answered HTTP 404/);
    assert.ok(!mock.writes.some(write => write.startsWith('POST /api/comments')), 'create_comment was called');
    assert.equal(rowStatus(run.stdout, 'delete_attachment'), 'FAIL');
    assert.equal(rowStatus(run.stdout, 'delete_page'), 'PASS');
    const left = [...mock.attachments.keys()].filter(id => id !== EXISTING_ATTACHMENT);
    assert.equal(left.length, 1);
    assert.match(run.stdout, new RegExp(`Not deleted, remove by hand: attachment ${left[0]}\\.`));
    assert.match(run.stdout, /1 failed/);
  } finally {
    await mock.close();
  }
});

test('a comments API that lists but cannot create fails the run instead of skipping', { skip }, async () => {
  const mock = mockBookStack({ noCommentCreate: true });
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'create_comment'), 'FAIL', run.stdout);
    assert.match(run.stdout, /create_comment: .*HTTP 404/);
    assert.equal(rowStatus(run.stdout, 'delete_comment'), undefined);
    assert.equal(rowStatus(run.stdout, 'delete_page'), 'PASS');
    assert.match(run.stdout, /1 failed/);
  } finally {
    await mock.close();
  }
});

test('a page saved outside the sandbox book is neither edited nor deleted', { skip }, async () => {
  const mock = mockBookStack({ wrongBook: true });
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'create_page'), 'FAIL');
    assert.match(run.stdout, new RegExp(`saved in book ${BOOK_ID + 1}`));
    assert.equal(rowStatus(run.stdout, 'other write checks'), 'SKIP');
    assert.equal(rowStatus(run.stdout, 'delete_page'), undefined);
    assert.deepEqual(mock.writes, ['POST /api/pages']);
    assert.deepEqual([...mock.pages.keys()], [11, 100]);
    assert.match(run.stdout, /search for \[mcp-smoke=[0-9a-z]+\] and delete it by hand/);
  } finally {
    await mock.close();
  }
});

test('a create_page receipt naming an existing page stops the write checks and deletes nothing', { skip }, async () => {
  const mock = mockBookStack({ pageReceiptId: 11 });
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'create_page'), 'FAIL', run.stdout);
    assert.match(run.stdout, /page 11 is not the page this run saved/);
    assert.equal(rowStatus(run.stdout, 'other write checks'), 'SKIP');
    for (const check of ['read back raw', 'replace_in_page', 'update_page tags', 'create_attachment', 'create_comment', 'delete_page']) {
      assert.equal(rowStatus(run.stdout, check), undefined, `${check} ran\n${run.stdout}`);
    }
    // Only the create was sent. The page it really made (100) is left for the search hint.
    assert.deepEqual(mock.writes, ['POST /api/pages']);
    assertExistingUntouched(mock, run.stdout);
    assert.ok(mock.pages.has(100));
    assert.match(run.stdout, /search for \[mcp-smoke=[0-9a-z]+\] and delete it by hand/);
    assert.ok(!(run.stdout + run.stderr).includes(PRIVATE_BODY), 'page body printed');
  } finally {
    await mock.close();
  }
});

test('attachment and comment receipts naming existing items are neither kept nor deleted', { skip }, async () => {
  const mock = mockBookStack({ attachmentReceiptId: EXISTING_ATTACHMENT, commentReceiptId: EXISTING_COMMENT });
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'create_attachment'), 'FAIL', run.stdout);
    assert.match(run.stdout, new RegExp(`does not list attachment ${EXISTING_ATTACHMENT} on page 100`));
    assert.equal(rowStatus(run.stdout, 'create_comment'), 'FAIL', run.stdout);
    assert.match(run.stdout, new RegExp(`does not list comment ${EXISTING_COMMENT} on page 100`));
    assert.equal(rowStatus(run.stdout, 'delete_attachment'), undefined);
    assert.equal(rowStatus(run.stdout, 'delete_comment'), undefined);
    // The confirmed page itself is still cleaned up; what the run added stays on it.
    assert.equal(rowStatus(run.stdout, 'delete_page'), 'PASS');
    assert.deepEqual([...mock.pages.keys()], [11]);
    assertExistingUntouched(mock, run.stdout);
  } finally {
    await mock.close();
  }
});

test('a page that lost its run tag is not deleted and is named for removal by hand', { skip }, async () => {
  const mock = mockBookStack({ dropTagsOnUpdate: true });
  const base = await mock.listen();
  try {
    const run = await writeRun(base);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'update_page tags'), 'FAIL', run.stdout);
    assert.equal(rowStatus(run.stdout, 'delete_page'), 'FAIL', run.stdout);
    assert.match(run.stdout, /page 100 was not deleted: .*no mcp-smoke=/);
    assert.ok(!mock.writes.includes('DELETE /api/pages/100'), mock.writes.join('\n'));
    assert.ok(mock.pages.has(100));
    assert.match(run.stdout, new RegExp(`Not deleted, remove by hand: page 100 in book ${BOOK_ID}\\.`));
    assertExistingUntouched(mock, run.stdout);
  } finally {
    await mock.close();
  }
});

test('nothing is written when the sandbox book cannot be read', { skip }, async () => {
  const mock = mockBookStack({ bookStatus: 403 });
  const base = await mock.listen();
  try {
    const run = await runScript({
      BOOKSTACK_BASE_URL: base, BOOKSTACK_TOKEN_ID: 'example-id', BOOKSTACK_TOKEN_SECRET: SECRET,
      BOOKSTACK_ENABLE_WRITE: 'true', SMOKE_BOOK_ID: String(BOOK_ID), SMOKE_WRITE: '1'
    });
    assert.equal(run.code, 1, run.stdout + run.stderr);
    assert.equal(rowStatus(run.stdout, 'get_book'), 'FAIL');
    assert.match(run.stdout, /HTTP 403/);
    assert.deepEqual(mock.writes, []);
  } finally {
    await mock.close();
  }
});
