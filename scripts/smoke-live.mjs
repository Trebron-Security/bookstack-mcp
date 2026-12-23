#!/usr/bin/env node
// Live smoke test of this checkout against a real, disposable BookStack.
//
// Starts src/index.ts with tsx using the caller's environment, over stdio or, with
// SMOKE_TRANSPORT=http, over HTTP on a loopback port. Connects with the MCP SDK client,
// lists the tools and reads one sandbox book (SMOKE_BOOK_ID): the book, a chapter,
// a page in every format, the page's attachments and a search within the book.
// With SMOKE_WRITE=1 it also creates a page in that book, reads it back in every
// format, edits it, replaces its tags, adds a link attachment, a comment and, over
// HTTP, a file sent through an upload slot, then deletes everything it created (the
// page goes to the recycle bin). An ID returned by the server under test is never
// trusted on its own: the script edits or deletes only what it has read back as its
// own (sandbox book, run name, run tag, saved text), so a server that returns the
// wrong ID cannot make it touch other content.
// Ctrl+C (SIGINT) or SIGTERM stops it after the check in progress and still deletes
// what the run created; a second one stops it at once and names what may be left.
// Prints a pass/fail table; exits 1 if any check failed, 2 if the environment is
// incomplete and 130 (SIGINT) or 143 (SIGTERM) when interrupted. See CONTRIBUTING.md.
//
// Output is limited to IDs, counts and short snippets: never tokens or page bodies.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// The tools this branch registers. A server listing more than these is fine.
const READ_TOOLS = [
  'search_content', 'search_pages', 'get_books', 'get_book', 'get_pages', 'get_page',
  'get_chapters', 'get_chapter', 'export_page', 'export_book', 'export_chapter',
  'get_recent_changes', 'get_shelves', 'get_shelf', 'get_attachments', 'get_attachment',
  'get_comments', 'get_comment', 'get_revisions', 'get_revision', 'get_revision_changes',
  'find_users', 'get_recycle_bin', 'list_images'
];
const WRITE_TOOLS = [
  'create_image', 'delete_image', 'create_book', 'create_chapter', 'update_book',
  'update_chapter', 'create_page', 'update_page', 'replace_in_page', 'create_shelf',
  'update_shelf', 'delete_shelf', 'create_attachment', 'update_attachment',
  'delete_attachment', 'delete_book', 'delete_chapter', 'delete_page', 'create_comment',
  'update_comment', 'delete_comment', 'restore_revision', 'restore_deleted',
  'permanently_delete', 'update_tags'
];
// Write checks need these; comments are checked only when create_comment is listed.
const WRITE_CHECK_TOOLS = ['create_page', 'update_page', 'replace_in_page', 'create_attachment', 'delete_attachment', 'delete_page'];
// Listed only for HTTP writer sessions with upload slots on; the upload checks need both.
const UPLOAD_TOOLS = ['create_upload_slot', 'create_file_attachment'];
// raw first: the other formats are judged against whether the page has stored HTML.
const FORMATS = ['raw', 'html', 'markdown', 'text'];
const TAG = 'mcp-smoke';
// Over HTTP the server listens here, with the default MCP and upload paths.
const LOOPBACK = '127.0.0.1';
const UPLOAD_PATH = '/mcp-upload';
const STARTUP_TIMEOUT_MS = 60_000;
// freePort() closes its probe before the server binds the port, so another process can
// take the port in between; the server then exits with EADDRINUSE. The script starts it
// again on a new port, this many times in all.
const PORT_ATTEMPTS = 3;
const PORT_TAKEN = 'another process took its port (EADDRINUSE)';
// Ctrl+C reaches every process in the terminal's process group, the server included.
// The stdio server ignores it, so it is still running to delete what the run created;
// the script closes it when done. The HTTP server runs in a group of its own (on Windows,
// without a console), so Ctrl+C does not reach it; it exits when the script's end of its
// stdin closes, however the script stops.
const STDIO_SERVER_PRELOAD = "data:text/javascript,process.on('SIGINT',()=>{})";
const HTTP_SERVER_PRELOAD = "data:text/javascript,process.stdin.on('end',()=>process.exit(0)).on('error',()=>process.exit(0)).resume()";

const USAGE = `Usage, from the repository root after npm ci:
  SMOKE_BOOK_ID=<sandbox book id> node --env-file=.env scripts/smoke-live.mjs

Required: BOOKSTACK_BASE_URL, BOOKSTACK_TOKEN_ID and BOOKSTACK_TOKEN_SECRET, as for the
server, and SMOKE_BOOK_ID, the ID of a book on a disposable or sandbox wiki.
Optional: SMOKE_WRITE=1 (needs BOOKSTACK_ENABLE_WRITE=true) creates, edits and deletes a
test page in that book. SMOKE_TRANSPORT=http runs the server over HTTP on a loopback port,
which adds the upload slot checks to the write checks. SMOKE_SEARCH_QUERY searches for
that instead of the book's and page's names.
Details: CONTRIBUTING.md, "Live smoke test".`;

const secrets = [process.env.BOOKSTACK_TOKEN_ID, process.env.BOOKSTACK_TOKEN_SECRET]
  .filter(value => typeof value === 'string' && value.trim().length >= 4);

/** Defence in depth: nothing printed should contain a token, but mask one if it does. */
function redact(text) {
  let out = String(text);
  for (const secret of secrets) out = out.split(secret).join('[redacted]');
  return out;
}

function snippet(value, max = 60) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function readConfig(env) {
  const problems = [];
  for (const name of ['BOOKSTACK_BASE_URL', 'BOOKSTACK_TOKEN_ID', 'BOOKSTACK_TOKEN_SECRET', 'SMOKE_BOOK_ID']) {
    if (!env[name]?.trim()) problems.push(`${name} is not set.`);
  }
  let origin = '';
  if (env.BOOKSTACK_BASE_URL?.trim()) {
    try {
      const url = new URL(env.BOOKSTACK_BASE_URL.trim());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
      origin = url.origin;
    } catch {
      problems.push('BOOKSTACK_BASE_URL must be an absolute http(s) URL.');
    }
  }
  const bookRaw = env.SMOKE_BOOK_ID?.trim() ?? '';
  const bookId = /^[1-9][0-9]{0,14}$/.test(bookRaw) ? Number(bookRaw) : NaN;
  if (bookRaw && !Number.isSafeInteger(bookId)) {
    problems.push('SMOKE_BOOK_ID must be a positive whole number: the ID of the sandbox book.');
  }
  const writeRaw = (env.SMOKE_WRITE ?? '').trim().toLowerCase();
  if (!['', '0', 'false', '1', 'true'].includes(writeRaw)) {
    problems.push('SMOKE_WRITE must be 1 to run the write checks, or 0 or unset for read checks only.');
  }
  const write = writeRaw === '1' || writeRaw === 'true';
  // Parsed exactly as the server parses it.
  const serverWrite = env.BOOKSTACK_ENABLE_WRITE?.toLowerCase() === 'true';
  if (write && !serverWrite) {
    problems.push('SMOKE_WRITE=1 needs BOOKSTACK_ENABLE_WRITE=true, or the server lists no write tools.');
  }
  const transportRaw = (env.SMOKE_TRANSPORT ?? '').trim().toLowerCase();
  if (!['', 'stdio', 'http'].includes(transportRaw)) {
    problems.push('SMOKE_TRANSPORT must be stdio (the default) or http.');
  }
  const transport = transportRaw === 'http' ? 'http' : 'stdio';
  return { problems, origin, bookId, write, serverWrite, transport, searchQuery: env.SMOKE_SEARCH_QUERY?.trim() ?? '' };
}

/**
 * The caller's environment for the server under test, with the token pair: OAuth and
 * account mapping are off. Over HTTP the server listens on `port` on the loopback
 * address with the default paths and Host check; with an `uploadDir` it also offers
 * upload slots at its own address, staged in that directory.
 */
function serverEnv(env, { transport = 'stdio', port = 0, uploadDir = '' } = {}) {
  const out = {};
  for (const [name, value] of Object.entries(env)) if (typeof value === 'string') out[name] = value;
  out.MCP_TRANSPORT = 'stdio';
  out.MCP_OAUTH_ENABLE = 'false';
  delete out.BOOKSTACK_USER_MAP_FILE;
  delete out.BOOKSTACK_TEAM_MAP_FILE;
  if (transport !== 'http') return out;
  out.MCP_TRANSPORT = 'http';
  out.MCP_HTTP_HOST = LOOPBACK;
  out.MCP_HTTP_PORT = String(port);
  for (const name of ['MCP_HTTP_PATH', 'MCP_HTTP_ALLOWED_HOSTS', 'MCP_UPLOAD_BASE_URL', 'MCP_UPLOAD_PATH',
    'BOOKSTACK_UPLOAD_DIR', 'BOOKSTACK_ALLOW_REQUEST_CREDENTIALS']) {
    delete out[name];
  }
  if (uploadDir) {
    out.MCP_UPLOAD_BASE_URL = `http://${LOOPBACK}:${port}`;
    out.BOOKSTACK_UPLOAD_DIR = uploadDir;
  }
  return out;
}

/**
 * Why `url` is not the upload URL of slot `id` on the server under test at `base`, or
 * '' if it is. The script sends a file only to that exact URL, never to one the
 * server under test names elsewhere.
 */
function uploadUrlProblem(url, base, id) {
  if (!base) return 'the script did not turn upload slots on for this server';
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) return 'upload_id is missing or not URL-safe';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'upload_url is not a URL';
  }
  const expected = new URL(`${base}${UPLOAD_PATH}/${id}`);
  if (parsed.origin !== expected.origin) return `upload_url points to ${parsed.origin}, not the server under test`;
  if (parsed.href !== expected.href) return `upload_url is not ${UPLOAD_PATH}/<upload_id> on the server under test`;
  return '';
}

/** A loopback port that was free a moment ago. */
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => resolve());
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(() => resolve()));
  return port;
}

/** Whether the server's output says it could not listen because its port was in use. */
function portWasTaken(output) {
  return /\bEADDRINUSE\b/.test(output);
}

/**
 * Resolves with `start(port)` for a port that was free a moment ago. The port is chosen
 * before the server starts, because MCP_UPLOAD_BASE_URL names it. When `start` reports
 * `portTaken`, stops that attempt and tries a new port, `attempts` times in all.
 */
async function onFreePort(start, { attempts = PORT_ATTEMPTS, pickPort = freePort } = {}) {
  for (let attempt = 1; ; attempt++) {
    const started = await start(await pickPort());
    if (!started.portTaken) return started;
    if (attempt >= attempts) {
      return { ...started, error: `${PORT_TAKEN} on ${attempts} attempts, each on a new port` };
    }
    await started.stop();
  }
}

/** BookStack search syntax ({filters}, [tags], "exact", -negation) stripped from a name. */
function searchTerms(name) {
  return String(name ?? '').replace(/[{}[\]"\\]/g, ' ').split(/\s+/)
    .filter(term => term && !term.startsWith('-')).join(' ');
}

class Skip {
  /** `note`, if given, is printed on its own line under the row: text too long for it. */
  constructor(reason, note = '') {
    this.reason = reason;
    this.note = note;
  }
}

class ToolError extends Error {
  constructor(tool, text) {
    super(`${tool}: ${text || 'error without a message'}`);
    this.text = text;
  }
}

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

/** Thrown instead of starting a check once the run is interrupted. */
class Interrupted extends Error {}

// The first SIGINT or SIGTERM sets `stopSignal`: no new check starts, except the
// clean-up's, which run once `cleaningUp` is set.
let stopSignal = '';
let cleaningUp = false;

const exitCodeFor = signal => (signal === 'SIGTERM' ? 143 : 130);

const rows = [];

function record(status, check, detail = '', note = '') {
  const text = snippet(redact(detail), 120);
  rows.push({ status, check, detail: text });
  console.log(`${status.padEnd(7)}${check.padEnd(22)}${text}`);
  if (note) console.log(`${' '.repeat(29)}${snippet(redact(note), 400)}`);
}

/** Runs one check and records it. Returns PASS, SKIP or FAIL. */
async function check(name, fn) {
  if (stopSignal && !cleaningUp) throw new Interrupted(stopSignal);
  try {
    const detail = await fn();
    if (detail instanceof Skip) {
      record('SKIP', name, detail.reason, detail.note);
      return 'SKIP';
    }
    record('PASS', name, detail ?? '');
    return 'PASS';
  } catch (error) {
    record('FAIL', name, error instanceof Error ? error.message : String(error));
    return 'FAIL';
  }
}

async function main() {
  const config = readConfig(process.env);
  if (config.problems.length) {
    console.error('Live smoke test not started:');
    for (const problem of config.problems) console.error(`  - ${problem}`);
    console.error(`\n${USAGE}`);
    return 2;
  }

  let Client;
  let StdioClientTransport;
  let StreamableHTTPClientTransport;
  try {
    ({ Client } = await import('@modelcontextprotocol/sdk/client/index.js'));
    ({ StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js'));
    ({ StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js'));
  } catch {
    console.error('Cannot load the MCP SDK client. Run npm ci in the repository root first.');
    return 2;
  }

  const { bookId } = config;
  const http = config.transport === 'http';
  const runId = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  console.log(`BookStack MCP live smoke test, run ${runId}`);
  console.log(`Server src/index.ts over ${http ? 'HTTP on a loopback port' : 'stdio'}; BookStack ${config.origin}; ` +
    `sandbox book ${bookId}; write checks ${config.write ? 'on' : 'off'}.\n`);
  console.log(`${'RESULT'.padEnd(7)}${'CHECK'.padEnd(22)}DETAIL`);

  // Server diagnostics go to stderr. Keep the end of it for a failure report;
  // the server never logs credentials or page content.
  let stderrTail = '';
  const keepStderr = chunk => { stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8000); };
  const printServerLog = () => {
    const lines = redact(stderrTail).split(/\r?\n/).filter(Boolean).slice(-20);
    if (lines.length) console.log(`\nServer stderr, last ${lines.length} lines:\n${lines.map(line => `  ${line}`).join('\n')}`);
  };

  // What this run has confirmed as its own and not yet deleted, by kind.
  const created = { page: 0, attachment: 0, file: 0, comment: 0 };
  const describeCreated = () => [
    created.comment && `comment ${created.comment}`,
    created.file && `file attachment ${created.file}`,
    created.attachment && `attachment ${created.attachment}`,
    created.page && `page ${created.page} in book ${bookId}`
  ].filter(Boolean);
  let writesStarted = false;
  let server = { stop: async () => {}, kill: () => {} };

  // The first signal lets the check in progress finish, then runs the clean-up; the
  // second stops at once.
  let wake = () => {};
  const stopped = new Promise(resolve => { wake = resolve; });
  let exiting = false;
  const onSignal = signal => {
    const again = signal === 'SIGINT' ? 'Press Ctrl+C again' : 'Send it again';
    if (exiting) return;
    if (!stopSignal) {
      stopSignal = signal;
      const next = cleaningUp ? 'already deleting what this run created'
        : writesStarted ? 'finishing the check in progress, then deleting what this run created'
          : 'stopping after the check in progress';
      console.log(`\n${signal}: ${next}. ${again} to stop at once.`);
      wake();
      return;
    }
    console.log(`\n${signal} again: stopping at once, before the clean-up is done.`);
    const left = describeCreated();
    if (left.length) console.log(`The clean-up did not finish. Check for these and remove them by hand: ${left.join('; ')}.`);
    if (writesStarted) console.log(`Search the sandbox book for [${TAG}=${runId}] to find anything else this run saved.`);
    exiting = true;
    server.kill();
    // Exit once what was printed has reached stdout, which may be a pipe.
    process.stdout.write('', () => process.exit(exitCodeFor(stopSignal)));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let transport;
  let uploadBase = '';
  if (http) {
    const started = await startHttpServer(config, keepStderr, stopped);
    server = started;
    if (started.error) {
      await server.stop();
      if (stopSignal) {
        console.log(`\nInterrupted by ${stopSignal} before the server was listening; nothing was read or written.`);
        return exitCodeFor(stopSignal);
      }
      record('FAIL', 'connect', `could not start the server over HTTP: ${started.error}`);
      printServerLog();
      return 1;
    }
    uploadBase = started.uploads ? started.base : '';
    transport = new StreamableHTTPClientTransport(new URL(`${started.base}/mcp`));
  } else {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', '--import', STDIO_SERVER_PRELOAD, join(root, 'src', 'index.ts')],
      cwd: root,
      env: serverEnv(process.env),
      stderr: 'pipe'
    });
    transport.stderr?.on('data', keepStderr);
    server.kill = () => {
      try {
        if (transport.pid) process.kill(transport.pid);
      } catch {
        // Already gone.
      }
    };
  }

  const client = new Client({ name: 'bookstack-mcp-smoke', version: '1.0.0' });
  try {
    await client.connect(transport);
  } catch (error) {
    record('FAIL', 'connect', `could not start or reach the server: ${error instanceof Error ? error.message : error}`);
    printServerLog();
    await client.close().catch(() => {});
    await server.stop();
    return 1;
  }

  const listed = new Set();
  const schemas = new Map();
  /** Whether the server's schema for `tool` has the argument `name`. */
  const takes = (tool, name) => Boolean(schemas.get(tool)?.properties?.[name]);
  const call = async (name, args) => {
    if (!listed.has(name)) throw new Error(`${name} is not listed by the server`);
    const result = await client.callTool({ name, arguments: args });
    const text = (Array.isArray(result.content) ? result.content : [])
      .filter(part => part.type === 'text').map(part => part.text).join('');
    if (result.isError) throw new ToolError(name, text);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${name} did not return JSON`);
    }
  };

  const leftovers = [];
  let pageMayExist = false;

  // Returning early from here skips the remaining checks, never the summary.
  const runChecks = async () => {
    await check('tools/list', async () => {
      const listing = (await client.listTools()).tools;
      for (const tool of listing) schemas.set(tool.name, tool.inputSchema);
      const tools = listing.map(tool => tool.name);
      for (const name of tools) listed.add(name);
      const missingRead = READ_TOOLS.filter(name => !listed.has(name));
      ensure(missingRead.length === 0, `read tools missing: ${missingRead.join(', ')}`);
      const writeListed = WRITE_TOOLS.filter(name => listed.has(name));
      if (config.serverWrite) {
        const missingWrite = WRITE_TOOLS.filter(name => !listed.has(name));
        ensure(missingWrite.length === 0, `write tools missing although BOOKSTACK_ENABLE_WRITE=true: ${missingWrite.join(', ')}`);
      } else {
        ensure(writeListed.length === 0, `write tools listed although writes are off: ${writeListed.join(', ')}`);
      }
      const uploadListed = UPLOAD_TOOLS.filter(name => listed.has(name));
      if (!config.serverWrite) {
        ensure(uploadListed.length === 0, `upload tools listed although writes are off: ${uploadListed.join(', ')}`);
      }
      const uploads = uploadListed.length === UPLOAD_TOOLS.length ? '; upload slot tools listed' : '';
      return `${tools.length} tools; write tools ${writeListed.length ? 'listed' : 'not listed'}${uploads}`;
    });

    // Read checks on the sandbox book.
    let book = null;
    await check('get_book', async () => {
      const result = await call('get_book', { id: bookId });
      ensure(result?.id === bookId, `returned book ${result?.id}, expected ${bookId}`);
      book = result;
      return `book ${bookId} "${snippet(result.name, 40)}"`;
    });
    if (!book) {
      record('SKIP', 'other checks', 'the sandbox book could not be read, so nothing else ran');
      return;
    }

    let firstPage = null;
    await check('get_pages', async () => {
      const result = await call('get_pages', { book_id: bookId, count: 20 });
      ensure(Array.isArray(result?.data), 'the response has no data list');
      const stray = result.data.filter(page => page.book_id !== bookId);
      ensure(stray.length === 0, `${stray.length} listed pages belong to other books`);
      firstPage = result.data[0] ?? null;
      return `${result.data.length} of ${result.total ?? '?'} pages in the book`;
    });

    await check('search_content', async () => {
      const own = config.searchQuery;
      const query = own || searchTerms(book.name);
      if (!query) return new Skip("the book's name has no searchable words; set SMOKE_SEARCH_QUERY");
      const result = await call('search_content', own ? { query, count: 20 } : { query, type: 'book', count: 20 });
      ensure(Array.isArray(result?.results), 'the response has no results list');
      if (!own) {
        ensure(result.results.some(item => item.type === 'book' && item.id === bookId),
          `book ${bookId} is not in the first 20 book results for its name; set SMOKE_SEARCH_QUERY to search for something else`);
      }
      const n = result.results.length;
      return `${n} result${n === 1 ? '' : 's'} for ${own ? 'SMOKE_SEARCH_QUERY' : "the book's name"}`;
    });

    /**
     * get_page in every format. With a marker, each must be non-empty and contain it.
     * When Markdown or text cannot be had for a page that has HTML (for Markdown, usually
     * because the API role lacks Export Content), get_page returns the rendered HTML with a
     * content_note saying why. The server documents that, so it is not a failure: the HTML
     * is checked like any other format, and the row is a SKIP with the server's note under it.
     */
    const readFormats = async (label, pageId, marker) => {
      let rawChars = 0;
      for (const format of FORMATS) {
        await check(`${label} ${format}`, async () => {
          const page = await call('get_page', { id: pageId, format });
          ensure(page?.id === pageId, `returned page ${page?.id}, expected ${pageId}`);
          const note = typeof page.content_note === 'string' ? page.content_note.trim() : '';
          const substituted = (format === 'markdown' || format === 'text') && page.content_format === 'html' && note !== '';
          ensure(substituted || page.content_format === format,
            `content_format is ${page.content_format}${page.content_format === 'html' ? ', with no content_note saying why' : ''}`);
          ensure(typeof page.content === 'string', 'the response has no content');
          const chars = page.content_total_chars ?? page.content.length;
          if (format === 'raw') rawChars = chars;
          if (marker) {
            ensure(chars > 0, 'content is empty');
            ensure(page.content.includes(marker), 'content lacks the text the page was saved with');
          } else if (chars === 0 && rawChars > 0 && format !== 'html') {
            throw new Error('content is empty although the page has stored HTML');
          }
          if (substituted) {
            return new Skip(`${format} not checked: get_page returned the page's HTML (${chars} chars), with this note:`, note);
          }
          return `page ${pageId}: ${chars} chars${page.content_truncated ? ', first part read' : ''}`;
        });
      }
    };

    if (firstPage) await readFormats('get_page', firstPage.id, null);
    else record('SKIP', 'get_page', 'the sandbox book has no pages to read');

    // More read paths, each scoped to the sandbox book.
    let chapter = null;
    await check('get_book contents', async () => {
      const contents = book.contents;
      ensure(Array.isArray(contents), 'get_book returned no contents list');
      const chapters = contents.filter(item => item?.type === 'chapter');
      const nested = chapters.flatMap(item => (Array.isArray(item.pages) ? item.pages : []));
      const stray = [...contents, ...nested].filter(item => item?.book_id !== undefined && item.book_id !== bookId);
      ensure(stray.length === 0, `${stray.length} items in the contents belong to other books`);
      chapter = chapters[0] ?? null;
      const pages = contents.filter(item => item?.type === 'page').length + nested.length;
      return `${chapters.length} chapter${chapters.length === 1 ? '' : 's'}, ${pages} page${pages === 1 ? '' : 's'}`;
    });

    await check('get_book no contents', async () => {
      if (!takes('get_book', 'include_contents')) return new Skip("this server's get_book has no include_contents option");
      const result = await call('get_book', { id: bookId, include_contents: false });
      ensure(result?.id === bookId, `returned book ${result?.id}, expected ${bookId}`);
      ensure(!('contents' in result), 'the response still has contents');
      ensure(result.name === book.name, 'its name differs from the one get_book returned with contents');
      return `book ${bookId} without its contents`;
    });

    await check('get_chapter', async () => {
      if (!chapter) return new Skip('the sandbox book has no chapters to read');
      const result = await call('get_chapter', { id: chapter.id });
      ensure(result?.id === chapter.id, `returned chapter ${result?.id}, expected ${chapter.id}`);
      ensure(result.book_id === bookId, `chapter ${chapter.id} is in book ${result.book_id}`);
      const pages = Array.isArray(result.pages) ? result.pages : [];
      const stray = pages.filter(page => page?.chapter_id !== undefined && page.chapter_id !== chapter.id);
      ensure(stray.length === 0, `${stray.length} of its pages belong to other chapters`);
      return `chapter ${chapter.id}: ${pages.length} page${pages.length === 1 ? '' : 's'}`;
    });

    await check('get_attachments', async () => {
      if (!firstPage) return new Skip('the sandbox book has no pages');
      const result = await call('get_attachments', { filter: { uploaded_to: firstPage.id }, count: 50 });
      ensure(Array.isArray(result?.data), 'the response has no data list');
      const stray = result.data.filter(item => item?.uploaded_to !== firstPage.id);
      ensure(stray.length === 0, `${stray.length} listed attachments belong to other pages`);
      const n = result.data.length;
      return `${n} attachment${n === 1 ? '' : 's'} on page ${firstPage.id}`;
    });

    await check('search_pages book', async () => {
      const own = config.searchQuery;
      const query = own || searchTerms(firstPage?.name);
      if (!query) {
        return new Skip(firstPage ? "the page's name has no searchable words; set SMOKE_SEARCH_QUERY" : 'the sandbox book has no pages');
      }
      const result = await call('search_pages', { query, book_id: bookId, count: 20 });
      ensure(Array.isArray(result?.results), 'the response has no results list');
      const stray = result.results.filter(item => item?.type !== 'page' || item.book_id !== bookId);
      ensure(stray.length === 0, `${stray.length} results are not pages in book ${bookId}`);
      if (!own) {
        ensure(result.results.some(item => item.id === firstPage.id),
          `page ${firstPage.id} is not in the first 20 results for its name in the book; set SMOKE_SEARCH_QUERY to search for something else`);
      }
      const n = result.results.length;
      return `${n} result${n === 1 ? '' : 's'} in the book for ${own ? 'SMOKE_SEARCH_QUERY' : "a page's name"}`;
    });

    if (!config.write) {
      record('SKIP', 'write checks', 'set SMOKE_WRITE=1, with BOOKSTACK_ENABLE_WRITE=true, to run them');
      return;
    }
    const missing = WRITE_CHECK_TOOLS.filter(name => !listed.has(name));
    if (missing.length) {
      record('FAIL', 'write checks', `not run; the server does not list ${missing.join(', ')}`);
      return;
    }

    // Write checks. Only IDs confirmed as this run's own content are recorded in
    // `created`; the finally below deletes those and nothing else.
    const hex = randomBytes(4).toString('hex');
    const marker = `smokemarker${hex}`;
    const before = `smokebefore${hex}`;
    const after = `smokeafter${hex}`;
    const pageName = `MCP smoke test ${runId}`;

    /**
     * Reads page `id` back with get_page and lists why it is not the page this run
     * saved: empty when it is. The run ID and marker are random, so only this run's
     * page carries them.
     */
    const notOwnPage = async (id, { withMarker }) => {
      const page = await call('get_page', { id, format: 'raw' });
      if (page?.id !== id) return [`get_page returned page ${page?.id}`];
      const problems = [];
      if (page.book_id !== bookId) problems.push(`it is in book ${page.book_id}`);
      if (page.name !== pageName) problems.push('it has another name');
      const tagged = Array.isArray(page.tags) && page.tags.some(tag => tag?.name === TAG && tag?.value === runId);
      if (!tagged) problems.push(`it has no ${TAG}=${runId} tag`);
      if (withMarker && !(typeof page.content === 'string' && page.content.includes(marker))) {
        problems.push('its content lacks the text this run saved');
      }
      return problems;
    };

    try {
      const createStatus = await check('create_page', async () => {
        writesStarted = true;
        const receipt = await call('create_page', {
          book_id: bookId,
          name: pageName,
          html: `<p>Smoke test page ${marker}, created by scripts/smoke-live.mjs and deleted when the run ends.</p>\n` +
            `<p>Replace target: ${before}</p>`,
          tags: [{ name: TAG, value: runId }],
          include_content: false,
          changelog: 'MCP smoke test'
        });
        ensure(Number.isInteger(receipt?.id) && receipt.id > 0, 'the receipt has no page ID');
        ensure(receipt.book_id === bookId, `the receipt says the page was saved in book ${receipt.book_id}`);
        const problems = await notOwnPage(receipt.id, { withMarker: true });
        ensure(problems.length === 0, `page ${receipt.id} is not the page this run saved: ${problems.join('; ')}`);
        created.page = receipt.id;
        return `page ${receipt.id}, editor ${receipt.editor ?? '?'}, revision ${receipt.revision_count ?? '?'}`;
      });
      // Unconfirmed, a page may still have been saved; the summary says how to find it.
      pageMayExist = !created.page;
      if (createStatus !== 'PASS') {
        record('SKIP', 'other write checks', 'no page confirmed as this run\'s, so nothing else is written or deleted');
        return;
      }
      const pageId = created.page;

      await readFormats('read back', pageId, marker);

      await check('replace_in_page', async () => {
        const result = await call('replace_in_page', { id: pageId, old_text: before, new_text: after, changelog: 'MCP smoke test edit' });
        ensure(result?.replaced === true, 'replaced is not true');
        ensure(result.format === 'html', `edited the ${result.format} source of an HTML page`);
        const page = await call('get_page', { id: pageId, format: 'raw' });
        ensure(page.content.includes(after) && !page.content.includes(before), 'the stored HTML does not show the edit');
        return `revision ${result.revision_count ?? '?'}${result.warning ? `; ${result.warning}` : ''}`;
      });

      await check('update_page tags', async () => {
        const tags = [{ name: TAG, value: runId }, { name: `${TAG}-step`, value: 'tags-updated' }];
        const receipt = await call('update_page', { id: pageId, tags, include_content: false });
        const saved = (Array.isArray(receipt?.tags) ? receipt.tags : []).map(tag => `${tag.name}=${tag.value}`);
        ensure(tags.every(tag => saved.includes(`${tag.name}=${tag.value}`)), `tags after the update: ${saved.join(', ') || 'none'}`);
        const page = await call('get_page', { id: pageId, format: 'raw' });
        ensure(page.content.includes(after), 'the page content changed when only tags were sent');
        return `${saved.length} tags saved; content kept`;
      });

      // An attachment or comment is recorded for deletion only once the confirmed
      // page's listing shows its ID with what this run sent. One that cannot be
      // confirmed stays on the test page.
      await check('create_attachment', async () => {
        const name = `MCP smoke link ${runId}`;
        const attachment = await call('create_attachment', { name, uploaded_to: pageId, link: 'https://example.com/' });
        ensure(Number.isInteger(attachment?.id) && attachment.id > 0, 'the response has no attachment ID');
        const list = await call('get_attachments', { filter: { uploaded_to: pageId }, count: 50 });
        ensure(Array.isArray(list?.data), 'get_attachments returned no list');
        const entry = list.data.find(item => item?.id === attachment.id && item.uploaded_to === pageId);
        ensure(entry, `get_attachments does not list attachment ${attachment.id} on page ${pageId}`);
        ensure(entry.name === name, `attachment ${attachment.id} on page ${pageId} does not have the name this run gave it`);
        created.attachment = attachment.id;
        return `link attachment ${attachment.id}, listed on the page`;
      });

      // Upload slots: only an HTTP server with slots on lists both tools. The file is
      // sent only to this server's upload URL for the slot, and attached only to the
      // confirmed page.
      if (UPLOAD_TOOLS.some(name => !listed.has(name))) {
        await check('create_upload_slot', async () => new Skip(http
          ? 'the server does not list create_upload_slot and create_file_attachment'
          : 'upload slots need the server over HTTP: set SMOKE_TRANSPORT=http'));
      } else {
        const fileName = `mcp-smoke-${runId}.txt`;
        const bytes = Buffer.from(`MCP smoke test upload ${runId} ${marker}\n`, 'utf8');
        let uploadId = '';
        await check('create_upload_slot', async () => {
          const slot = await call('create_upload_slot', { file_name: fileName });
          const problem = uploadUrlProblem(slot?.upload_url, uploadBase, slot?.upload_id);
          ensure(!problem, `${problem}; nothing was sent`);
          const response = await fetch(slot.upload_url, {
            method: 'PUT', body: bytes, headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(60_000)
          });
          const sent = await response.json().catch(() => null);
          ensure(response.status === 201, `the upload got HTTP ${response.status}${sent?.error ? `: ${sent.error}` : ''}`);
          ensure(sent?.bytes === bytes.length, `the server received ${sent?.bytes} bytes, not ${bytes.length}`);
          ensure(sent.sha256 === createHash('sha256').update(bytes).digest('hex'), "the SHA-256 the server reports is not the file's");
          uploadId = slot.upload_id;
          return `${bytes.length} bytes sent to the slot; SHA-256 matches`;
        });

        if (uploadId) {
          await check('file attachment', async () => {
            const name = `MCP smoke file ${runId}`;
            const attachment = await call('create_file_attachment', { uploaded_to: pageId, upload_id: uploadId, name });
            ensure(Number.isInteger(attachment?.id) && attachment.id > 0, 'the response has no attachment ID');
            const list = await call('get_attachments', { filter: { uploaded_to: pageId }, count: 50 });
            ensure(Array.isArray(list?.data), 'get_attachments returned no list');
            const entry = list.data.find(item => item?.id === attachment.id && item.uploaded_to === pageId);
            ensure(entry, `get_attachments does not list attachment ${attachment.id} on page ${pageId}`);
            ensure(entry.name === name, `attachment ${attachment.id} on page ${pageId} does not have the name this run gave it`);
            created.file = attachment.id;
            return `file attachment ${attachment.id}, listed on the page`;
          });
        }

        if (created.file) {
          await check('get_attachment', async () => {
            const id = created.file;
            const args = takes('get_attachment', 'include_content') ? { id, include_content: true } : { id };
            const saved = await call('get_attachment', args);
            ensure(saved?.id === id && saved.uploaded_to === pageId, `get_attachment returned attachment ${saved?.id} on page ${saved?.uploaded_to}`);
            ensure(saved.external === false, 'it is not stored as a file');
            ensure(saved.extension === 'txt', `its extension is ${saved.extension}, not txt`);
            if (typeof saved.content !== 'string') return `file attachment ${id}; its content was not returned`;
            ensure(Buffer.from(saved.content, 'base64').equals(bytes), 'its content is not the file this run sent');
            return `file attachment ${id}; content matches the file sent`;
          });
        }
      }

      if (!listed.has('create_comment')) {
        record('SKIP', 'create_comment', 'the server does not list comment tools');
      } else {
        await check('create_comment', async () => {
          // BookStack before v25.11 has no comments API and answers 404 to the list.
          // Once the list works, a 404 from create_comment is a failure, not a skip.
          try {
            await call('get_comments', { page_id: pageId, count: 1 });
          } catch (error) {
            if (error instanceof ToolError && /HTTP 404/.test(error.text)) {
              return new Skip('get_comments answered HTTP 404: no comments API here (needs BookStack v25.11+)');
            }
            throw error;
          }
          const body = `MCP smoke test comment ${runId}`;
          const comment = await call('create_comment', { page_id: pageId, html: `<p>${body}</p>` });
          ensure(Number.isInteger(comment?.id) && comment.id > 0, 'the response has no comment ID');
          const list = await call('get_comments', { page_id: pageId });
          ensure(Array.isArray(list?.data), 'get_comments returned no list');
          ensure(list.data.some(item => item?.id === comment.id && item.commentable_id === pageId),
            `get_comments does not list comment ${comment.id} on page ${pageId}`);
          // The listing has no body, so read the comment itself.
          const saved = await call('get_comment', { id: comment.id });
          ensure(saved?.id === comment.id && typeof saved.html === 'string' && saved.html.includes(body),
            `comment ${comment.id} does not hold the text this run posted`);
          created.comment = comment.id;
          return `comment ${comment.id}, listed on the page`;
        });
      }
    } finally {
      // Clean up in reverse order, also after an interruption. Each delete is a check
      // of its own; what is deleted leaves `created`.
      cleaningUp = true;
      const remove = async (key, kind, tool, id, name = tool) => {
        const status = await check(name, async () => {
          await call(tool, { id });
          return `${kind} ${id} deleted`;
        });
        if (status === 'FAIL') leftovers.push(`${kind} ${id}`);
        else created[key] = 0;
      };
      if (created.comment) await remove('comment', 'comment', 'delete_comment', created.comment);
      if (created.file) await remove('file', 'file attachment', 'delete_attachment', created.file, 'delete uploaded file');
      if (created.attachment) await remove('attachment', 'attachment', 'delete_attachment', created.attachment);
      if (created.page) {
        const id = created.page;
        const status = await check('delete_page', async () => {
          // Checked again just before the delete: still this run's page.
          const problems = await notOwnPage(id, { withMarker: false });
          if (problems.length) {
            throw new Error(`page ${id} was not deleted: it no longer reads as this run's page (${problems.join('; ')})`);
          }
          await call('delete_page', { id });
          try {
            await call('get_page', { id, format: 'raw' });
          } catch (error) {
            if (error instanceof ToolError && /HTTP 404/.test(error.text)) return `page ${id} moved to the recycle bin`;
            throw new Error(`deleted, but reading it back to confirm failed: ${error instanceof Error ? error.message : error}`);
          }
          throw new Error(`page ${id} can still be read after delete_page`);
        });
        if (status === 'FAIL') leftovers.push(`page ${id} in book ${bookId}`);
        else created.page = 0;
      }
    }
  };

  try {
    await runChecks();
  } catch (error) {
    if (!(error instanceof Interrupted)) throw error;
  } finally {
    await client.close().catch(() => {});
    await server.stop();
  }

  const count = status => rows.filter(row => row.status === status).length;
  const failed = count('FAIL');
  if (stopSignal) console.log(`\nInterrupted by ${stopSignal}: the checks after the one in progress did not run.`);
  console.log(`\n${count('PASS')} passed, ${failed} failed, ${count('SKIP')} skipped.`);
  if (leftovers.length) {
    console.log(`Not deleted, remove by hand: ${leftovers.join('; ')}.`);
  }
  if (pageMayExist) {
    console.log('No page was confirmed as this run\'s, so nothing else was written or deleted. ' +
      `If BookStack saved one, search for [${TAG}=${runId}] and delete it by hand.`);
  }
  if (failed) printServerLog();
  if (stopSignal) return exitCodeFor(stopSignal);
  return failed ? 1 : 0;
}

/**
 * Starts src/index.ts over HTTP on a free loopback port, with upload slots when the
 * server can write, and waits for its "listening" line. Resolves with the server's
 * address and controls, and with `error` set if it did not start.
 */
function startHttpServer(config, onStderr, stopped) {
  return onFreePort(port => startHttpServerOn(port, config, onStderr, stopped));
}

/** One attempt of startHttpServer(), on `port`; `portTaken` says whether to try another. */
async function startHttpServerOn(port, config, onStderr, stopped) {
  const base = `http://${LOOPBACK}:${port}`;
  // A new directory of its own: at startup the server removes staged files it finds there.
  const uploadDir = config.serverWrite ? await mkdtemp(join(tmpdir(), 'bookstack-mcp-smoke-')) : '';
  // Interrupted since the last attempt stopped, or while this one's port and directory
  // were chosen: start nothing.
  if (stopSignal) {
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    return { base, uploads: false, error: 'interrupted', portTaken: false, stop: async () => {}, kill: () => {} };
  }
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', HTTP_SERVER_PRELOAD, join(root, 'src', 'index.ts')], {
    cwd: root,
    env: serverEnv(process.env, { transport: 'http', port, uploadDir }),
    stdio: ['pipe', 'ignore', 'pipe'],
    // See HTTP_SERVER_PRELOAD.
    detached: process.platform !== 'win32',
    windowsHide: true
  });
  child.stdin.on('error', () => {});
  const exited = new Promise(resolve => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  // Later than 'exit': its stderr has been read to the end.
  const closed = new Promise(resolve => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  let startup = '';
  child.stderr.on('data', chunk => {
    onStderr(chunk);
    if (startup.length < 64_000) startup += chunk.toString('utf8');
  });

  const removeUploadDir = () => {
    if (!uploadDir) return;
    try {
      rmSync(uploadDir, { recursive: true, force: true });
    } catch {
      // Only this run's generated file can be in it.
    }
  };
  const kill = () => {
    if (running()) child.kill('SIGKILL');
    removeUploadDir();
  };
  const stop = async () => {
    if (running()) {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    }
    if (uploadDir) await rm(uploadDir, { recursive: true, force: true }).catch(() => {});
  };

  const error = await new Promise(resolve => {
    let settled = false;
    const done = reason => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.off('data', onData);
      resolve(reason);
    };
    // Registered after the listener above, so `startup` already holds each new chunk.
    const onData = () => {
      const match = /listening on http:\/\/[^\s/]+:(\d+)/.exec(startup);
      if (match) done(Number(match[1]) === port ? '' : `it reported port ${match[1]}, not ${port}`);
    };
    const timer = setTimeout(() => done(`no "listening" line within ${STARTUP_TIMEOUT_MS / 1000} s`), STARTUP_TIMEOUT_MS);
    child.stderr.on('data', onData);
    closed.then(() => done(portWasTaken(startup) ? PORT_TAKEN
      : `it exited (${child.signalCode ?? child.exitCode ?? 'not started'}) before listening`));
    stopped.then(() => done('interrupted'));
  });
  // Not listening yet, so it has served nothing: end it now rather than wait for it to
  // start far enough to read the end of its stdin.
  if (error === 'interrupted' && running()) child.kill('SIGKILL');
  return { base, uploads: Boolean(uploadDir), error, portTaken: error === PORT_TAKEN, stop, kill };
}

// Run when started as a script; the tests import the helpers.
function startedAsScript() {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (startedAsScript()) {
  main().then(code => {
    process.exitCode = code;
  }, error => {
    console.error(`Smoke test stopped unexpectedly: ${redact(error instanceof Error ? error.stack ?? error.message : error)}`);
    process.exitCode = 1;
  });
}

export { onFreePort, portWasTaken, readConfig, searchTerms, serverEnv, uploadUrlProblem };
