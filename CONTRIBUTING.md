# Contributing to BookStack MCP

Start with the [documentation index](docs/README.md) for user-facing behavior. Use a disposable BookStack instance for manual write testing; the automated suite uses fixtures/local mock servers and does not need production credentials.

## Development environment

Use **Node 24 LTS** (recommended) or Node 22, npm, and Python 3 for the HOL reporting tests. CI uses Node 22; the Docker image uses Node 26 and runs the test suite during its build before pruning development dependencies. The test command needs Node's test-file glob support introduced in Node 21, so the package's runtime `engines` minimum is not sufficient for development. `npm test` works on Windows, macOS and Linux.

```bash
git clone https://github.com/ttpears/bookstack-mcp.git
cd bookstack-mcp
npm ci
npm run type-check
npm test
npm run build
python3 -m unittest discover -s scripts -p 'test_report_hol.py'
node scripts/check-plugin.mjs
```

In Windows `cmd.exe`, the single quotes in the HOL test command become part of the file pattern, so no tests run, and `python3` may not exist. Use double quotes and the `py` launcher, or `python`:

```bat
py -3 -m unittest discover -s scripts -p "test_report_hol.py"
```

`npm ci` uses the lockfile and runs the `prepare` build. The explicit build is still useful after editing source. `npm run type-check` checks the source as the build does (`tsconfig.json`), then the tests too (`tsconfig.test.json`); the build leaves the tests out. Use `npm install` when deliberately changing dependencies and commit the lockfile with that change. Run `npm audit` when evaluating dependency security; do not apply `npm audit fix --force` without reviewing its compatibility impact.

### Run against a test wiki

Provision BookStack using its [official installation guidance](https://www.bookstackapp.com/docs/admin/installation/), on a disposable database and storage volume. Create a dedicated API user with the least permissions your test needs; enable **Access System API** and **Export Content** for WYSIWYG-to-Markdown fallback. Token ID and Secret are separate values.

```bash
cp .env.example .env
# Edit .env with your disposable BookStack URL and token pair.
node --env-file=.env --import tsx src/index.ts
```

This starts TypeScript in stdio mode and waits for an MCP client. It does not open a browser or print a prompt. `npm run dev` also runs the TypeScript entry point, but **does not load `.env` or enable file watching**. To watch explicitly:

```bash
node --watch --env-file=.env --import tsx src/index.ts
```

For a local HTTP test using the same private `.env`:

```bash
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 \
  node --env-file=.env --import tsx src/index.ts
```

This listens on port 8080 by default; change `MCP_HTTP_PORT` in the file if necessary. Set `MCP_TRANSPORT=http` in `.env` instead on shells without POSIX inline environment assignment. Do not expose this unauthenticated development listener publicly.

To test compiled code with an MCP client, configure its command as `node`, arguments as the absolute path to `dist/index.js`, and provide the required environment values. [MCP Inspector](https://github.com/modelcontextprotocol/inspector) can also inspect tools, resources, and prompts; keep tokens in private configuration rather than pasted into shared transcripts.

### Live smoke test

The automated suite only talks to mock services. Before deploying a build, `scripts/smoke-live.mjs` checks this checkout against a real BookStack. As for any manual testing, use a disposable wiki rather than a production one (see [SECURITY.md](SECURITY.md)); the script works only inside one sandbox book there. It starts `src/index.ts` with tsx using your environment, over stdio or, with `SMOKE_TRANSPORT=http`, over HTTP. It connects with the MCP SDK client, runs the checks below and prints a pass/fail table. It exits 1 if any check failed, 2 without starting the server if the environment is incomplete, and 130 after Ctrl+C (143 after SIGTERM).

Create a sandbox book first: the script will not run without its ID. For the read checks only:

```bash
SMOKE_BOOK_ID=12 node --env-file=.env scripts/smoke-live.mjs
```

In PowerShell, set the variable first: `$env:SMOKE_BOOK_ID = '12'; node --env-file=.env scripts/smoke-live.mjs`. Variables already set in the shell take precedence over `.env`.

| Variable | Purpose |
|---|---|
| `BOOKSTACK_BASE_URL`, `BOOKSTACK_TOKEN_ID`, `BOOKSTACK_TOKEN_SECRET` | Required, as for the server |
| `SMOKE_BOOK_ID` | Required: the sandbox book. If the token cannot read it, nothing else runs |
| `SMOKE_WRITE` | `1` adds the write checks. Needs `BOOKSTACK_ENABLE_WRITE=true` |
| `SMOKE_TRANSPORT` | `stdio` (the default) or `http`. Over HTTP the write checks also cover upload slots |
| `SMOKE_SEARCH_QUERY` | Search for this instead of the book's name and the first page's name |
| `BOOKSTACK_ENABLE_WRITE` | As for the server. `tools/list` must show the write tools exactly when it is `true` |

The server always runs in token mode: the script sets `MCP_OAUTH_ENABLE=false` and drops the account-mapping file variables. Over stdio it sets `MCP_TRANSPORT=stdio`. With `SMOKE_TRANSPORT=http` it starts the server on a free port on `127.0.0.1` and connects to `/mcp` over Streamable HTTP. If another process takes that port before the server listens, it starts the server again on a new port, with three attempts in all. It does not pass on your `MCP_HTTP_PATH`, `MCP_HTTP_ALLOWED_HOSTS`, `MCP_UPLOAD_BASE_URL`, `MCP_UPLOAD_PATH`, `BOOKSTACK_UPLOAD_DIR` or `BOOKSTACK_ALLOW_REQUEST_CREDENTIALS`, so the server uses the default paths and Host check. With `BOOKSTACK_ENABLE_WRITE=true` it turns upload slots on at the server's own address, staged in a new temporary directory that it removes at the end. To check that a deployment's writer role has what the write checks need, give a separate API user on the disposable wiki the same role permissions and pass its token pair as `BOOKSTACK_TOKEN_ID` and `BOOKSTACK_TOKEN_SECRET`. Don't copy a production deployment's tokens, such as the `BOOKSTACK_WRITE_TOKEN_ID` pair, into a local `.env`.

**Read checks:** `tools/list` (every read tool on this branch; write tools only when enabled), `get_book` on the sandbox book, `get_pages` filtered to it, `search_content` for the book's name, and `get_page` in each format on the first page in the book, if it has one. Markdown of an HTML page comes from BookStack's export, which needs **Export Content** on the API role. Without it, or when the export fails or returns nothing, `get_page` returns the page's rendered HTML with a `content_note`, as documented in [TOOLS.md](docs/TOOLS.md#read-a-large-page). The script checks that HTML like any other format and marks the Markdown row SKIP, with the server's note on the line below; it fails only if the HTML is wrong or comes without a note. Grant **Export Content** to have Markdown checked too.

The read checks also look at the book's `contents` from `get_book`, and call `get_book` with `include_contents: false` when the server has that option. They read the book's first chapter with `get_chapter`, list the first page's attachments with `get_attachments`, and run `search_pages` with the book's ID for the first page's name. Every item returned must belong to the sandbox book, and the search for the page's name must find it.

**Write checks** (`SMOKE_WRITE=1`): create an HTML page in the sandbox book tagged `mcp-smoke=<run id>`, read it back in every format and check each is non-empty and holds the saved text (a Markdown read answered with HTML is a SKIP, as above), edit it with `replace_in_page`, replace its tags with `update_page` and check the content survived, add a link attachment, and add a comment when the server lists comment tools. Comments are skipped only when `get_comments` answers HTTP 404, as BookStack before v25.11 does; if comments can be listed, a failed `create_comment` fails the run. The script then deletes the comment, the attachment and the page, which goes to the recycle bin, and lists anything it could not delete. If a run is stopped before it can clean up, search the book for `[mcp-smoke]` to find what it left.

**Upload slot checks** (`SMOKE_TRANSPORT=http` with `SMOKE_WRITE=1`): run when the server lists `create_upload_slot` and `create_file_attachment`. The script gets a slot, sends a small generated text file to its URL with one PUT and checks the byte count and SHA-256 in the answer. It attaches the file to the test page with `create_file_attachment`, reads it back with `get_attachment` and checks the content when the response includes it. The file attachment is deleted with the rest. The script sends the file only to the slot's URL on the server it started, never to another address. It does not print the URL, which works as a credential until the slot is used.

**Interrupting a run:** Ctrl+C or SIGTERM lets the check in progress finish, skips the rest and still deletes what the run created. A second one stops at once and names what may be left. The server keeps running until the clean-up is done: over stdio it ignores Ctrl+C, and over HTTP it does not get it. Either way it stops when the script does.

The script does not take an ID from the server it is testing on trust, since a wrong ID is the kind of fault it is meant to catch. After `create_page` it reads the page back and goes on only if it is in the sandbox book with the run's name, tag and text; otherwise it writes and deletes nothing more and prints the tag to search for. It deletes an attachment or comment only after the page's listing shows that ID with the name or text it sent, and it checks the page's name and tag again just before deleting it. Anything it cannot confirm is left where it is and its check fails, so the script does not change or delete content it did not create.

The output holds IDs, counts and short snippets, never tokens or page bodies. When a check fails, the last lines of the server's stderr follow the table. `src/smoke-live-script.test.ts` runs the script against a mock BookStack, so the test suite catches a broken script, but only a real wiki shows that BookStack still answers the way the mocks assume.

### Test upload slots by hand

The smoke test covers upload slots with `SMOKE_TRANSPORT=http`, against a server it starts itself. To check them through an MCP client by hand, against the sandbox book, start a loopback HTTP server with slots on:

```bash
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 BOOKSTACK_ENABLE_WRITE=true \
  MCP_UPLOAD_BASE_URL=http://127.0.0.1:8080 \
  node --env-file=.env --import tsx src/index.ts
```

Connect an MCP client such as MCP Inspector to `http://127.0.0.1:8080/mcp` (Streamable HTTP), pick a page in the sandbox book, then:

1. Call `create_upload_slot` with `{"file_name": "smoke.txt"}` and note `upload_id` and `upload_url`.
2. Send a file: `printf 'upload slot smoke test\n' > smoke.txt && curl -sS --fail -T smoke.txt '<upload_url>'`. Expect HTTP 201 with the byte count and SHA-256; a second PUT to the same URL gets 409.
3. Call `create_file_attachment` with `{"uploaded_to": <page id>, "upload_id": "<upload_id>"}`. A second call with the same `upload_id` must fail.
4. Call `get_attachments` with `{"filter": {"uploaded_to": <page id>}}`: the file is listed. `get_attachment` with its ID gives its `download_url`; opened while signed in to BookStack, it serves the file you sent.
5. Delete it with `delete_attachment`, then stop the server.

Until it is used or expires, the upload URL is the only credential the upload needs, so keep it out of shared logs and transcripts.

## Repository map

| Path | Responsibility |
|---|---|
| `src/index.ts` | Tool/resource registration, startup configuration, stdio and HTTP routing |
| `src/bookstack-client.ts` | BookStack API calls, response shaping, editor content, slug cache |
| `src/prompts.ts` | Four read-workflow prompt templates |
| `src/oauth/` | Entra OAuth broker, token validation, in-memory/Redis state |
| `src/session-registry.ts` | HTTP session lifetime and capacity |
| `src/request-credentials.ts` | Opt-in request credential context |
| `src/image-source.ts` | Image retrieval, file/host policy, size/type checks |
| `src/util/` | Body limits, rate-limit handling, concurrency, safe errors, word counts |
| `src/test-support/` | Test-only helpers for HTTP server processes and condition waits; excluded from the build |
| `scripts/` | MCPB packaging, plugin consistency checks, the [live smoke test](#live-smoke-test), HOL reporting and its tests |
| `.github/workflows/` | CI, image previews, HOL Guard, protected releases |

## Tests and review expectations

The TypeScript suite covers API tool behavior, tags, raw page source, revision summaries, images, request credentials, HTTP sessions/bodies, OAuth and atomic state consumption, safe errors, rate limits, concurrency, and the live smoke script. Python tests cover the HOL reporting contract. The suite uses mock HTTP services and store fixtures; it does not replace testing interoperability against the BookStack/client versions affected by a change, which the [live smoke test](#live-smoke-test) helps with.

Run the checks above before submitting code, plus targeted manual testing when behavior depends on a real wiki, Redis deployment, or client UI.

The suite must stay safe to run more than once at a time on one host, such as parallel worktrees or CI jobs sharing a runner:

- Never bind a fixed port. Mock services listen on port `0` and read back the assigned port. Start the server as an HTTP process with `startHttpServer()` from `src/test-support/http-server.ts`: with a plain environment the server binds port `0` and reports the port it got; when it must know its own URL at startup (`MCP_SERVER_URL`, `MCP_UPLOAD_BASE_URL`), pass a function and the helper reserves a free port, retrying on another one if a different process takes it first. Readiness comes from the server process itself: a test-only preload reports the address its HTTP server bound, so it does not depend on the wording of the startup line or on polling a port that another run might own.
- Wait for background work, such as staged-file cleanup or sweeps, with `waitFor()` and its generous deadline rather than a fixed sleep or retry count; a loaded host can delay timers and disk operations by seconds.

A test of a timeout, expiry or deadline should not wait for it in real time, which is slow and can fail on a busy host. Use node:test's mock timers (`t.mock.timers.enable()`) and move the clock with `tick()`, as the upload slot expiry tests do. The mock replaces the global timers and `Date`, but not a function imported by name from `node:timers/promises`. To make such a wait mockable, import the module's default export and call `timersPromises.setTimeout()` through it, as `src/util/rate-limit.ts` does. If the code also reads `Date.now()` to work out time left, mock `Date` too, or a slow host still changes the result. A helper that waits in such a test must not read its own deadline from `Date`, which stands still until `tick()`: `waitFor()` uses `performance.now()` and the named `node:timers/promises` sleep, so it still gives up on time there.

For a focused test during development:

```bash
node --import tsx --test src/page-raw-format.test.ts
```

Add regression coverage for meaningful behavior changes and security boundaries. For documentation changes, check commands against the implementation, validate relative links/anchors, parse JSON/YAML examples, and verify environment names/defaults. Do not freeze a test count or audit result into documentation; both change over time.

Preserve these behavior guarantees when changing tools:

- Read-only defaults and BookStack permission checks; OAuth role/subject binding on reused sessions.
- Numeric coercion for client compatibility and validation appropriate to IDs, offsets, sizes, and sort priorities.
- Compact responses with canonical URLs; bounded page content without duplicate source fields.
- HTML editor source versus Markdown source; full-list tag replacement semantics.
- Sanitized errors and stderr diagnostics, with no credential or private page-body logging.
- Explicit HTTP image-source controls and opt-in credential overrides.

## Submit a change

Create a focused branch, make the change, run relevant checks, then open a PR explaining the problem, resulting behavior, and validation. Update user-facing docs when tools, configuration, permissions, or deployment behavior changes. Keep `.env`, tokens, private wiki content, generated `dist/`, and package bundles out of Git.

Commit messages should explain the reason for the change. Do not add AI attribution lines or emoji. CI runs type checks, tests, a build, plugin checks, and HOL Guard; non-draft PRs also build a container preview. Same-repository PRs publish that preview; forks do not.

For vulnerabilities, use [private reporting](SECURITY.md#reporting-a-vulnerability) instead of a public issue containing exploit details.

## Versions and releases

Documentation-only changes normally need no package version bump. Runtime/package releases synchronize `package.json`, `package-lock.json`, the Claude, Codex, Cursor, and Gemini manifests, and their exact npm launcher pins. CI creates the version tag after merge, then publishing waits for the protected `release` environment approval. Follow the [release runbook](docs/RELEASING.md); never publish npm locally or remove the approval gate to bypass it.
