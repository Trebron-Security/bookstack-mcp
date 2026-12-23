# Tools and recipes

[Documentation index](README.md) · [Configuration](CONFIGURATION.md) · [Client setup](CLIENTS.md)

This is a task-oriented companion to MCP `tools/list`, which provides the exact schemas for your running version. Examples below are **tool argument objects**, not raw HTTP or JSON-RPC envelopes. Replace sample IDs with IDs returned by your wiki. Numeric parameters generally accept numbers or numeric strings.

## First search

Try this read-only request in your assistant. Substitute a topic you know is in your wiki.

> Find the onboarding checklist in BookStack. Read the page, summarize the first three steps, and link to the source. If several teams have checklists, show me the book names before choosing one.

To check the same workflow tool by tool, use the following sequence.

| Step | Tool and example arguments | What to check |
|---|---|---|
| Check access | `get_books` with `{"count":5}` | Confirm you can see a familiar book. If needed, [page through the list](#find-and-read-documentation). |
| Find a page | `search_pages` with `{"query":"onboarding","count":5}` | Pick the intended page ID from the results. A book ID identifies a different object. |
| Read the source | `get_page` with `{"id":42}` | Replace `42` with that page ID. Follow [content pagination](#read-a-large-page) if truncated and use the returned URL for the citation. |

If the search is empty, try a distinctive word from a visible title. For a permissions error, check the [effective BookStack account](CONFIGURATION.md#credentials-and-permissions) before changing roles.

## Read tools

These 24 tools are registered in read-only mode. BookStack permissions can still deny individual calls.

| Tool | Purpose / key arguments |
|---|---|
| `search_content` | Full-text search: `query`, optional `type`, `book_id`, `count`, `offset` |
| `search_pages` | Page search: `query`, optional `book_id`, `count`, `offset` |
| `get_books` / `get_book` | List books with pagination/filter/sort; read one by `id`, with its contents tree unless `include_contents: false` ([details](#read-a-books-details)) |
| `get_pages` / `get_page` | List by book/chapter; read one in a selected format with content pagination, or its metadata only with `include_content: false` |
| `get_chapters` / `get_chapter` | List chapters, optionally by `book_id`; read one by `id` |
| `get_shelves` / `get_shelf` | List shelves; read a shelf and its books |
| `get_attachments` / `get_attachment` | List files/links; get details and a `download_url`: `link` for links, `size_bytes` for files (`size_note` instead for files too large to read). File content only with `include_content: true`, up to 1 MiB ([details](#read-an-attachment)) |
| `get_comments` / `get_comment` | List, optionally by `page_id`; read a comment (BookStack v25.11+) |
| `get_revisions` / `get_revision` | List page revisions, optionally by `page_id`; read one in a selected format (BookStack v26.12+) |
| `get_revision_changes` | HTML diff of a revision against the one before it (v26.12+) |
| `list_images` | List gallery images, optionally by `uploaded_to` page ID |
| `find_users` | Resolve partial name/email/slug to a user slug; requires administrative access |
| `get_recycle_bin` | List deletions; requires administrative access |
| `export_page` / `export_book` / `export_chapter` | Export by `id` and `format` |
| `get_recent_changes` | Recently updated content, newest first; `type`, `days`, `limit` |

Most list tools default to `offset: 0`, `count: 50`, with count capped at 500 where specified by the schema. The two search tools return 20 results by default and up to 500 per call, or up to that many of each content type on BookStack before v25.11 ([details](#search-within-a-book), [older versions](#search-paging-before-bookstack-v2511)). `sort` and `filter` use the underlying BookStack API syntax; check your instance's `/api/docs` for supported fields.

`get_recent_changes` takes whole numbers: `days` from 1 to 3650 (default 30) and `limit` from 1 to 100 (default 20). It returns the `limit` most recently updated items, newest first, from everything updated on or after `date_threshold`, plus `total`, the number of matches in that window. `date_threshold` is the date `days` ago, taken from the current UTC time. BookStack compares that date with its stored update times in its own time zone, its `APP_TIMEZONE` setting (UTC by default), so the window starts at midnight there. With `type: "all"`, results cover pages, chapters, books and shelves (`type: "bookshelf"`), and `totals` gives the count per type. It reads BookStack's list endpoints sorted by `updated_at`, so the items are always the newest and each call costs one API request per type (four for `all`), plus the cached `/books` lookup that page and chapter URLs share with other tools. Items carry list fields and `url`, not tags or content; draft pages appear only to the API account that owns them.

On the list, get, export and write tools, IDs, `offset` and `count` must be whole numbers. So must the character `limit` of `get_page`, `get_revision` and `get_revision_changes`. IDs start at 1 and `offset` at 0. The one exception is `update_page`'s `chapter_id`, which also takes 0. A list tool's `count` is 1 to 500. The search tools and `get_recent_changes` keep their own limits.

## Write tools

These 25 tools appear only when [write-mode requirements](CONFIGURATION.md#credentials-and-permissions) are met. Two more, the upload tools in the table, also need [upload slots](CONFIGURATION.md#file-upload-slots) turned on. Tool visibility is not a grant of BookStack permission.

| Tool | Purpose / important behavior |
|---|---|
| `create_book` / `update_book` / `delete_book` | Manage books; deletion goes to the recycle bin |
| `create_chapter` / `update_chapter` / `delete_chapter` | Manage chapters, move via `book_id`, reorder via `priority`; create, and update when renaming, refuse a name the book already has unless `allow_duplicate: true` ([details](#create-a-chapter)) |
| `create_page` / `update_page` / `delete_page` | Manage page source, location, order (`priority`), tags, and revision summary; create/update support optional short receipts (see below) |
| `replace_in_page` | Replace one exact occurrence of text in a page's stored source, without resending the page |
| `create_shelf` / `update_shelf` / `delete_shelf` | Manage shelf metadata and book membership |
| `update_tags` | Add or remove tags on a page, book, chapter, or shelf while keeping the others ([details](#update-tags-only)) |
| `create_attachment` / `update_attachment` / `delete_attachment` | Create **link** attachments, update metadata, or delete; file uploads use `create_file_attachment` |
| `create_image` / `delete_image` | Upload gallery image bytes from a file/URL, or delete an image and thumbnails |
| `create_upload_slot` / `create_file_attachment` | HTTP only, opt-in: get a one-time URL to send a file to, then attach it to a page ([details](#attach-a-file)) |
| `create_comment` / `update_comment` / `delete_comment` | Comment HTML, threaded replies, archive/unarchive (v25.11+) |
| `restore_revision` | Put a page back to an earlier revision (v26.12+) |
| `restore_deleted` / `permanently_delete` | Use a recycle-bin `deletion_id`; administrative permissions required |

### Links in descriptions

Books, chapters, and shelves have a plain `description` and a `description_html` (BookStack v23.12+, up to 2,000 characters). Writing `description` replaces the stored HTML with plain text, which removes any links. To set or keep links, pass `description_html` to the create or update tool:

```json
{"id": 12, "description_html": "<p><a href=\"https://example.com/docs\">Docs</a></p>"}
```

To change part of an existing description, read `description_html` with `get_book`, `get_chapter`, or `get_shelf` first and send the whole value back. BookStack keeps only simple elements (`p`, `a`, `ol`, `ul`, `li`, `strong`, `span`, `em`, `br`, `code`) and drops text outside a top-level element. If both fields are sent, `description_html` wins. Omit both to leave the description unchanged.

## Find and read documentation

Start with a targeted search, then fetch only the relevant pages:

```json
{"query": "onboarding {type:page}", "count": 10, "offset": 0}
```

Pass this to `search_content`. For pages in a known book, use `search_pages`:

```json
{"query": "deployment", "book_id": 12, "count": 10}
```

For author filters, BookStack expects a **user slug** or `me`, not a numeric user ID: `"{created_by:jane-doe}"`, `"{updated_by:me}"`, or `"{owned_by:jane-doe}"`. Use `find_users` if your account can access user lookup; otherwise obtain the slug from an administrator. Numeric author filters are rejected to avoid misleading results. This includes the negated form, such as `"-{created_by:5}"`, and a numeric ID with spaces around it. BookStack ignores case, spaces, `-` and `_` in the filter name, so `"{CREATED_BY:5}"` is rejected too. To leave out a user's content, put `-` before the filter: `"-{created_by:jane-doe}"`. BookStack has no `!` negation and ignores a filter such as `"{!created_by:jane-doe}"`, so that form is rejected. A filter with no value, such as `"{created_by}"`, is rejected, because BookStack skips it. Write `me` exactly, in lower case with no spaces: BookStack looks `"{created_by: me}"` or `"{created_by:ME}"` up as a user slug, so those forms are rejected too. Text inside a quoted phrase or a `[tag]` search is not a filter, so a phrase search such as `"\"{created_by:5}\""` is passed on. `me` refers to the effective BookStack token account, which may be shared by many connector users.

List pagination and content pagination are separate. To continue a list (`get_books`, `get_pages` and the other list tools), advance `offset` by the number of returned entries until the list is exhausted. To continue a search, pass the response's `next_offset` as `offset` until it is `null` (see [Search results](#search-results)), rather than advancing by the number returned: on BookStack before v25.11 a search can return more than `count` results, and that would skip some (see [Search paging before BookStack v25.11](#search-paging-before-bookstack-v2511)). A search/list response is a preview, not the complete page body.

### Search results

Both search tools put a summary ahead of the results, for example (shortened):

```json
{"search_query": "vpn", "search_url": "https://wiki.example.com/search?term=vpn", "total": 57, "returned": 10, "next_offset": 10, "results": [{"id": 42, "name": "VPN setup", "slug": "vpn-setup", "book_id": 12, "url": "https://wiki.example.com/books/network/page/vpn-setup", "type": "page", "tags": [], "book": {"id": 12, "name": "Network", "slug": "network"}, "content_preview": "...install the VPN client, then import the profile from the..."}]}
```

- `total` is BookStack's count of the query's matches, not the number returned; with a book filter it counts the matches in the book. `returned` is the number of results in this response. `total` is left out only when the count is not known, as can happen with a book filter before BookStack v26.09 ([Search within a book](#search-within-a-book)).
- To continue a search, pass `next_offset` as `offset`. It is `null` when no more results can be reached by paging.
- Each result keeps the fields BookStack sends, such as `id`, `name`, `slug`, `type`, `book_id`, `chapter_id`, `created_at`, `updated_at` and `tags`, and from BookStack v24.12 the parent `book` and, for a page in a chapter, `chapter` (`id`, `name`, `slug`).
- `url` is the link BookStack gives the result, so it follows BookStack's own `APP_URL` setting. BookStack before v21.12 sends none; then one is built from `BOOKSTACK_BASE_URL`, as other tools build theirs, so search links differ from theirs only where `BOOKSTACK_BASE_URL` is not BookStack's `APP_URL`.
- `content_preview` is BookStack's search preview as plain text: about 260 characters of the item's text around the matched terms, with the highlighting removed, references such as `&amp;` decoded and whitespace collapsed, then cut at words to about 200 characters, with `...` marking each cut. A cut never leaves invalid text, and never splits a character as a reader sees it, such as a letter with an accent mark, an emoji or a flag, unless that one character is too long to fit. Nor does a cut fall inside a `...`, and where the kept text already starts or ends with `...` or `…`, as at a gap BookStack's preview marks, no second one is added. The cut keeps the first matched term and up to 32 characters after it, so when BookStack's preview ends near that term, the text kept ends there and starts with `...`. A result with no text, such as a book without a description, has none, and neither does any result from BookStack before v21.12. BookStack's `preview_html` is not passed on; its name part repeats `name`.
- Every search returns results in this shape: a search of the whole wiki, BookStack's book search, and the older versions' scan described below.

`get_recent_changes` does not search; its items are list rows without `content_preview` (see [Read tools](#read-tools)).

### Search within a book

Pass `book_id` to `search_pages` for pages, or to `search_content` for pages and chapters. A `{book_id:12}` term in the query does the same:

```json
{"query": "deployment {book_id:12}", "count": 10}
```

BookStack's general search ignores a `{book_id:...}` term and searches the whole wiki, so the server takes the term out of the query and scopes the search itself. The response says so in `book_filter`, placed ahead of the results. Its `search_query` is the query without the term.

On **BookStack v26.09 and later**, the server sends the search to BookStack's book search (`GET /api/search/book/{id}`), which searches only that book's pages and chapters, so every match in the book can be reached by paging. `book_filter` is just `{"book_id": 12}`, and `total` is BookStack's count of matches in the book.

On **earlier versions**, which have no book search, BookStack answers that request with HTTP 404, one extra request per search. The server then reads BookStack's ranked results for the whole wiki 100 at a time and keeps the ones in that book, stopping once it has enough or after checking 500, for example `"book_filter": {"book_id": 12, "scanned": 200}`:

- `scanned` is how many results from the whole wiki were checked. Every returned result is in the book.
- `truncated: true`, with a `note`, means 500 results were checked without finding enough results in the book, and BookStack had more. Matches in the book that rank lower may be missing. `next_offset` is then `null`, since paging on would check the same results. Add more specific search terms rather than paging further. When a window fills exactly before the scan has checked every match, `next_offset` is set, and the next window can come back empty with `truncated: true`.
- BookStack's own count covers the whole wiki, so `total` is given only once the scan has checked every match, as the number found in the book.

On every version:

- `offset` counts results within the book.
- A `book_id` and a `{book_id:...}` term naming different books, an excluded book (`-{book_id:12}`), and `type` `book` or `bookshelf` with a book filter are refused with an error.
- Books and shelves are never in a book. With a book filter, a `{type:...}` term in the query that names only books or shelves, such as `{type:book}`, is refused too. One that also names pages or chapters is narrowed to them: `{type:page|book}` is sent as `{type:page}`, and `search_query` shows that. BookStack uses only the last `{type:...}` term and reads `-{type:book}` as `{type:book}`, so the server checks that last term, with or without the `-`.
- The server reads the query the way BookStack does: quoted phrases first, then `[tags]`, then `{filters}`. A `{book_id:...}` or `{type:...}` that BookStack does not read as a filter is left alone, such as one inside a phrase, a tag or another `{...}`, or one with a line break before its `}`.
- With a book filter and no `type`, `search_content` searches only pages and chapters, unless the query has a `{type:...}` term that BookStack applies. BookStack ignores one inside a phrase or tag, and one written another way, such as `{Type:page}` or `{ type:page}`.

Both search tools take whole numbers: `count` from 1 to 500 (default 20), `offset` from 0 and `book_id` from 1. BookStack returns at most 100 search results per request and pages them with a page number. The server translates `count` and `offset` into those pages. When `offset` is a multiple of `count` and `count` is 100 or less, that is one request. Other windows, up to 500 results, take one request per 100 results they span. Queries are limited to 2,000 characters.

#### Search paging before BookStack v25.11

BookStack before v25.11 searches each content type separately, pages each type's results on its own, and merges the pages. On those versions, a search that can match more than one type, such as `search_content` without `type`, returns up to `count` results **of each type** for the same `count` and `offset`, ranked within the response. When a response holds more than `count` results, a `note` ahead of the results says so and, if more follow, gives the next `offset`. Continue with `offset` plus `count`, which is what `next_offset` gives, not plus the number of results returned, or results are skipped.

- `total` adds up the matches of every type, so it can be more than the results left to page through. `next_offset` is set only while some type filled its `count`, and is `null` once none did. When a type's last results fill its `count` exactly, the window `next_offset` points to can hold none.
- `search_pages`, and `search_content` with a `type`, search one type and page the same way on every version.
- The server tells the two ways apart from BookStack's responses. On any version, a window that starts after BookStack's first 100 results, is not a single BookStack page and holds more than one type can take one extra one-result request to tell.
- A book filter on these versions checks at most 500 results: the highest-ranked pages and chapters taken from each type's results.

### Read a book's details

`get_book` returns the book with `contents`: every chapter and page in it, with their metadata. That is large for a big book. To read only the book's name, `description`, `description_html`, tags and other metadata, call `get_book` with:

```json
{"id": 12, "include_contents": false}
```

Omitting `include_contents` or passing `true` includes `contents`. `include_content`, the spelling `get_page` uses, is accepted as the same option; giving both with different values is an error. BookStack still sends the whole book to the server; the option only leaves `contents` out of the tool response. To list part of a large book, use `get_chapters` or `get_pages` with its `book_id`.

### Read a large page

Call `get_page`:

```json
{"id": 42, "format": "markdown", "offset": 0, "limit": 20000}
```

The response has `content`, `content_format`, `content_total_chars`, `content_offset`, `content_returned_chars`, `content_truncated`, and `content_next_offset`. If `content_next_offset` is not `null`, use it for the next call with the same format. Repeat until `null`. Offsets use JavaScript string positions, not byte counts or model tokens; use the returned offset rather than estimating it.

Every chunk must have the same `content_format` and `content_total_chars` as the first. If either differs, the page was edited between calls or came back in another format (see the HTML substitute below), and the offsets no longer line up: discard the chunks and restart at offset 0.

The default content limit is 50,000 characters, maximum 200,000, and `limit` must be a whole number. Supported formats are `markdown` (default), `html`, `text`, and `raw`. WYSIWYG pages use a Markdown export fallback when needed, requiring **Export Content** permission. `text` comes from BookStack's plain-text export, which starts with the page name; it needs the same permission, and without it the server strips tags from the rendered HTML instead.

A page with content is never returned as empty. If `markdown` or `text` comes back empty but the page has HTML, the response carries the rendered HTML instead, with `content_format: "html"` and a `content_note` that says why, for example:

```json
{"id": 42, "editor": "wysiwyg", "content_format": "html", "content_note": "This page has no Markdown source (its content is stored as HTML) and BookStack refused its Markdown export, which needs the Export Content permission on the API account, so its rendered HTML is returned instead. It is the rendered reader view, not the stored source: to edit the page, read format raw and send that back as update_page.html.", "content_total_chars": 1834, "content": "<h2 id=\"bkmrk-steps\">Steps</h2>..."}
```

This happens to WYSIWYG pages when the API account lacks **Export Content**, when the export fails, or when it returns nothing. The note says which. "Refused" means BookStack answered 403: grant the account **Export Content** to restore Markdown reads of those pages. "Failed" means any other error, such as a timeout or a server error, and a later read may return Markdown. The server logs a refusal to stderr once per process, and each failure every time. Always check `content_format` before treating `content` as Markdown. The substitute is the rendered reader view, with includes expanded and content filtered, so never edit it and save it back: to edit the page, read `format: "raw"` and send that as `update_page.html` (see [Edit without losing source or tags](#edit-without-losing-source-or-tags)). `content_note` appears when a substitution was made, and on a `markdown` read of a Markdown-editor page that holds only HTML (see below). The `html` and `raw` formats are never substituted, and a page with no content still returns empty content in the format you asked for.

A page can have `editor: "markdown"` but no stored Markdown, for example after an account without the change-editor permission saved it as HTML. A `markdown` read of such a page returns BookStack's Markdown export of its HTML, with a `content_note` that says so. Saving Markdown to it with `update_page` replaces the stored HTML. To keep the HTML, edit `format: "raw"` and save it back as `html`.

Each call decides the format again. If the export works on one call and fails on the next, for example on a timeout or a server error, a paged Markdown read switches to HTML part way, or the reverse. Apply the paging rule above: when a chunk's `content_format` or `content_total_chars` differs from the first chunk's, restart at offset 0. A substituted chunk after the first also says so in its `content_note`.

### Check a page without reading it

Pass `include_content: false` to `get_page` for the page's metadata without its body:

```json
{"id": 42, "include_content": false}
```

The response has the page fields (`name`, `editor`, `revision_count`, `updated_at`, `tags`, `word_count`, `url` and similar) with `content_format` and `content_total_chars`, plus `content_note` in the cases above: when the HTML substitute applies, or when the Markdown is an export of a Markdown-editor page's HTML. It has no `content` or paging fields; `offset` and `limit` are ignored. `include_contents`, the spelling `get_book` uses, is accepted as the same option. `content_total_chars` is the size a full read of the same `format` would return, so a Markdown read of a WYSIWYG page still calls the Markdown export to measure it.

## Edit without losing source or tags

Read the current page and inspect `editor` before editing. Fetch every content chunk, and check for concurrent changes before saving a replacement. Updates replace the supplied source; they are not patches or automatic merges.

| Page editor | Read with `get_page` | Write with `update_page` |
|---|---|---|
| HTML/WYSIWYG | `format: "raw"` | `html` containing the complete revised editor source |
| Markdown | `format: "markdown"` | `markdown` containing the complete revised Markdown |
| Markdown, holding only HTML (a `markdown` read carries a `content_note` saying it has no stored Markdown) | `format: "raw"` | `html` containing the complete revised editor source |

`format: "html"` is the rendered reader view: includes may be expanded and editor attributes filtered out. Saving it can lose those original structures. For Markdown pages, saving any `html` clears the stored Markdown source. Send one source format appropriate to the editor.

For example, update a Markdown page after reading its complete source:

```json
{"id": 42, "markdown": "# Onboarding\n\nThe complete revised page content goes here.", "changelog": "Clarify the first-day checklist"}
```

`create_page` and `update_page` return the saved page by default, with the same paging fields as `get_page`, in its stored source: `markdown` for Markdown pages and `raw`, the stored editor HTML, for HTML (WYSIWYG) pages. `content_format` says which. This is the same source `get_page` returns for those formats and the base for the next save: send it back as `update_page.markdown` or `update_page.html`. It is never the rendered `html` reader view. Like `get_page`, the echo holds at most the first 50,000 characters: it is the complete source only when `content_truncated` is `false` (`content_next_offset` is `null`). Otherwise read the rest with `get_page` in that `content_format`, from `content_next_offset`, before editing; saving the truncated echo would cut off the end of the page. A Markdown page saved as HTML by an account without the change-editor permission keeps `editor: "markdown"` but has no Markdown left, so its stored HTML is returned as `raw` with a `content_note`. If BookStack's response has no `raw_html`, the rendered `html` is returned with a `content_note` saying not to save it back. Echoes never call the Markdown export. Pass `include_content: false` to receive a short receipt instead: `id`, `name`, `slug`, `book_id`, `chapter_id`, `priority`, `draft`, `editor`, `revision_count`, `updated_at`, `tags`, `word_count` and `url`. This avoids echoing content you just sent. Omit the option or pass `true` when you need the saved source, for example to see how BookStack stored it, including the `id` attributes it adds to HTML blocks, before the next edit.

`changelog` is optional, 1–180 characters, on both `create_page` and `update_page`. BookStack v26.09+ saves it in page history; older versions ignore it.

### Edit part of a page

`replace_in_page` changes one passage without sending the whole page back, which matters on large pages:

```json
{"id": 42, "old_text": "Restart the service.", "new_text": "Restart the service, then check the health endpoint.", "changelog": "Add health check step"}
```

- `old_text` is literal and must occur exactly once in the stored source: the `markdown` format when the page holds Markdown source, otherwise `raw`. BookStack keeps Markdown only from a Markdown save and clears it on every HTML save, so `replace_in_page` decides by the stored source, not the `editor` field. The two can disagree after an API save by an account that cannot change editors: a page saved as Markdown can report `editor: "wysiwyg"`, and a page saved as HTML can report `editor: "markdown"`. `replace_in_page` edits the stored Markdown or HTML respectively, and the response's `format` says which source was edited. Whitespace, line endings and case must match. Zero or several matches fail and nothing is saved; add surrounding text to make the match unique.
- `new_text` is literal (`$&` and `$1` are not special). An empty string deletes `old_text`. Identical `old_text` and `new_text` save nothing.
- The server reads the full source itself and saves it back in the same editor format. Only the source and `changelog` are sent, so name, tags and location are unchanged.
- The response is compact: `id`, `name`, `format`, `revision_count`, `updated_at`, `url` and `replaced`.

For several changes to one page, pass `edits` instead of `old_text` and `new_text`:

```json
{"id": 42, "edits": [
  {"old_text": "| 2026-01 | pending |", "new_text": "| 2026-01 | done |"},
  {"old_text": "<!-- log end -->", "new_text": "| 2026-02 | pending |\n<!-- log end -->"}
], "changelog": "Close January"}
```

- Up to 50 edits. Each `old_text` is matched against the page as it is now, before any edit is applied, so one edit can't create or remove another's match, and two edits can swap text.
- All of them are saved in one revision, or none are. If any `old_text` is missing or repeated (the error names which edit), or two edits overlap, nothing is saved. Adjacent edits are fine.
- The response adds `edits`, the number that changed something.

**HTML pages and `id` attributes.** When BookStack saves HTML, it adds `id="bkmrk-..."` to new paragraphs, headings and other blocks. Text you've just inserted with an opening tag such as `<p>` won't match the same way on the next call. Match on text inside an element (`Restart the service.`) rather than on its tags, or read the page with `format: "raw"` before the next edit. Markdown pages aren't affected.

BookStack's API has no conditional update. The server reads the page again just before saving and refuses if `revision_count` or `updated_at` changed. Writes to the same page from this server (`replace_in_page`, `update_page`, `update_tags`, `restore_revision` and `delete_page`) run one at a time. Sessions on this server that use different BookStack accounts wait for each other too, because an edit can be lost whichever account saves over it. A later full-content `update_page` can still replace an earlier edit; callers must avoid submitting stale page snapshots.

The save is never resent as it was. If BookStack answers it with HTTP 429, nothing was saved, so the server waits for the `Retry-After` delay, reads the page again and recomputes the edit, up to three attempts in all; a save another client made during the wait is kept. A save that fails any other way (a timeout or a server error) may or may not have been applied, so it is reported rather than retried.

That narrows the window in which another client's save can be overwritten; it does not close it. A save by another BookStack client can still land between the final check and this server's save. If `revision_count` moved by more than one during the save, the response includes a `warning`; check the page's revisions.

### Update tags only

To add or remove some tags and keep the rest, call `update_tags` with the item's `type` (`page`, `book`, `chapter`, or `shelf`) and `id`. The server reads the current tags, applies the change, and saves only the tag list, so you don't resend the tags you keep:

```json
{"type": "page", "id": 42, "remove": [{"name": "Environment"}], "add": [{"name": "Environment", "value": "Production"}, {"name": "Reviewed"}]}
```

- `remove` takes a `name` to remove that tag with any value, or a `name` and `value` to remove only that pair. Removals apply first. Each `add` is then appended after the existing tags unless a tag with the same name and value is already there. To change a value, remove the name and add it again, as above; the tag moves to the end of the list.
- Omit `value` in `add` for a name-only tag. Names and values match exactly, including case, after trimming. BookStack trims white space, including non-breaking spaces, and invisible characters such as zero-width spaces from both ends when it saves. The server trims the same way before it compares or measures tags. Tags you don't name are kept as they are.
- A name or value in `add` may be at most 191 characters after trimming, the column size BookStack creates. BookStack would cut a longer one short without an error, and the shortened tag would then never match a repeat of the call, so the server refuses it before saving anything. `remove` has no length limit.
- BookStack drops a tag whose name is empty or `0` after trimming, and saves the rest of the list without an error. The server refuses such a name in `add` before saving anything.
- The response is compact: `type`, `id`, `name`, `changed`, `before`, `after`, and `url`, plus `not_found` listing removals that matched no tag. If the change leaves the list as it was, nothing is saved and `changed` is `false`. If the tags BookStack reports as saved differ from the ones sent, `after` shows the saved ones and a `warning` says so.
- Only the tags are sent. Page content and editor source, names, descriptions, locations, and a shelf's books are unchanged. As with any page update, BookStack increases the page's `revision_count`.
- **Pages need BookStack v21.08 or later.** Earlier versions save a page update that has no `html` or `markdown` with empty content, and store no revision of that save, so a tag change wipes the page body; the previous content is only in its earlier revisions. On those versions, don't use `update_tags` or a tags-only `update_page` on pages; send the tags with the page's full source instead.
- Writes from this server to the same item run one at a time: `update_tags` waits for other `update_tags` calls and for `update_book`, `update_chapter`, or `update_shelf` on that item, and on pages for every other page write. So a parallel call from this server cannot slip in between the read and the save and lose tags. Another BookStack client can still save in between; on pages, a `revision_count` jump of more than one adds a `warning`. If BookStack answers the save with HTTP 429, the server waits, reads the tags again, and reapplies the change, up to three attempts.

To replace the whole list instead, read the existing tags (for a book, `get_book` with `include_contents: false` is enough), then send the complete list as `tags` to `update_page`, `update_book`, `update_chapter`, or `update_shelf`:

```json
{"id": 42, "tags": [{"name": "Environment", "value": "Production"}, {"name": "Reviewed", "value": ""}]}
```

Omitting `tags` preserves them; `tags: []` removes all. An empty `value` makes a name-only tag. Here and in the create tools, each tag name and value may be at most 191 characters after trimming; a longer one is refused before anything is saved, as BookStack would cut it short. Page tag-only updates need no `html` or `markdown` and preserve editor source on BookStack v21.08 or later (see above). Book, chapter, page, and shelf create/update tools support tags; retain every tag you intend to keep when supplying a replacement.

Here and in the create tools, a `tags` list with a tag whose name is empty or `0` after trimming is refused before anything is saved, as BookStack would drop that tag without an error.

### Create, move, or reorder

Create a Markdown page with `create_page`:

```json
{"name": "Deployment checklist", "book_id": 12, "chapter_id": 7, "markdown": "# Deployment checklist\n\n- Verify backups\n- Verify health"}
```

Move a page to a book's top level with `update_page`:

```json
{"id": 42, "book_id": 12, "chapter_id": 0, "priority": 10}
```

`chapter_id: 0` takes the page out of its chapter and puts it at the top level of `book_id`. Leave out `book_id` to keep the page in its current book. A null or empty `chapter_id` is refused, not read as 0.

To move into a chapter, pass its ID as `chapter_id`. A `chapter_id` other than 0 decides the book: BookStack moves the page into that chapter's book and does not use `book_id`, even if it names another book. `priority` is a non-negative integer; lower values sort first. `update_chapter` also supports `book_id` and `priority`.

`create_page` also accepts `priority`, so a page that must sort first, such as the newest entry in a newest-first log chapter, is placed in the same call:

```json
{"name": "2026-12-04 maintenance", "book_id": 12, "chapter_id": 7, "html": "<p>Patched both hosts.</p>", "priority": 0}
```

Without `priority`, BookStack adds the page after its siblings, or where the book's automatic sort rule puts it. The priority orders the page among the chapter's pages, or among the book's top-level pages and chapters. Pages with the same priority have no defined order between them, so give the new page a lower priority than the page that is first now (renumber the others with `update_page` if that one is already `0`).

BookStack v23.08+ applies `priority` on create. If the created page has another priority, the response starts with a `warning`; the page was created, so do not create it again. There are two known causes, and `update_page` cannot set the priority in either case: the book has an automatic sort rule, which renumbers its contents after every save, or BookStack is older than v23.08, which ignores `priority` on page writes.

`update_page` checks a `priority` it sends the same way. If the saved page has another priority, the response starts with a `warning`. The rest of the update was saved, and sending the same `priority` again will not change the result.

### Create a chapter

BookStack lets one book hold several chapters with the same name, so a repeated or retried create can add a second chapter and split pages between the two. To prevent that, `create_chapter` lists the book's chapters first and refuses a name that is already in use. Names match ignoring case, spaces at either end, and how accented letters are encoded (both names are put in Unicode NFC before they are compared):

```json
{"book_id": 12, "name": "Runbooks"}
```

If the book has a "Runbooks" chapter, the call fails, nothing is created, and the error gives that chapter's `id` and `url` so you can use it instead. To create a second chapter with the same name on purpose, add `"allow_duplicate": true`; that skips the check.

- The check sees only chapters the BookStack account can see. A chapter hidden from it by permissions is not found.
- It reads up to 20 pages of the chapter list, 10,000 chapters at BookStack's default API page size. A book with more chapters than that is refused unless `allow_duplicate` is `true`. If the list can't be read, the error says so and nothing is created.
- Creates and renames in the same book through one server process run one at a time, so two parallel calls can't both pass the check. Another BookStack client using the same name at the same moment can still make a duplicate.

`update_chapter` runs the same check when `name` changes the chapter's name. It compares the new name with the book's other chapters, or with the chapters of the book given in `book_id` when the chapter also moves. If one matches, or the check can't run, nothing is changed; a match's error gives that chapter's `id` and `url`. `"allow_duplicate": true` skips the check. Keeping the current name, or changing only its case or spacing, is not checked. Neither is a move without a new name, so moving a chapter can still give a book two chapters with one name.

## Upload a gallery image

Call `create_image` with an existing page ID and **exactly one** source:

```json
{"url": "https://images.example.com/architecture.png", "uploaded_to": 42, "name": "Architecture overview"}
```

For a local stdio client, the source can instead be `"file_path": "/absolute/path/architecture.png"`. Paths are resolved on the MCP server. Uploading to a remote server does not read the user's local filesystem.

PNG, JPEG, GIF, WebP, and SVG are supported up to 50 MiB. The response includes BookStack's hosted URL, thumbnails, and `content.html` / `content.markdown` snippets for insertion into the page. Uploading the image does not itself insert it into page source; perform a separate page update.

HTTP URL sources require `BOOKSTACK_IMAGE_ALLOWED_HOSTS=images.example.com` (including every redirect destination). HTTP local files require an explicit opt-in. Source downloads never receive the BookStack token. BookStack can impose smaller upload limits. `delete_image` deletes the image and its thumbnails and can break existing page references.

## Exports, attachments, comments, and recovery

- **Export:** pass `{"id": 42, "format": "pdf"}` to `export_page`, or use `html`, `markdown`, `plaintext`, or `zip`. Text formats return content; PDF/ZIP return BookStack web download URLs, which may require a separate browser login. A URL is not a downloaded local file. To build a PDF/ZIP URL the server reads only the item and its book, so the API account needs no **Export Content** for it; the browser user who opens the link does. If BookStack returns an empty text export, `export_page`, `export_book` and `export_chapter` return an error.
- **Link attachment:** `create_attachment` takes `name`, `uploaded_to`, and `link`. File attachments already in BookStack can be listed/read, but this create tool adds URLs rather than uploading file bytes.
- **File attachment:** see [Attach a file](#attach-a-file). To read one, see [Read an attachment](#read-an-attachment).
- **Comment:** `create_comment` takes `page_id` and `html`; use `parent_id` to reply. `update_comment` can change `html` or set `archived` to `true`/`false`. These endpoints require BookStack v25.11+.
- **Page history:** list revisions with `get_revisions` (`{"page_id": 42, "sort": "-id"}` for newest first), then pass a revision's `id`, not its `revision_number`, to `get_revision`, `get_revision_changes`, or `restore_revision`. Restoring replaces the page's current name and content. These endpoints require BookStack v26.12+ and permission to view revisions.
- **Recovery:** get the **deletion ID** from `get_recycle_bin`, then call `restore_deleted` with `{"deletion_id": 123}`. This is not the original page/book/chapter ID. `permanently_delete` uses the same deletion ID and is irreversible. Do not assume attachments, images, or comments have the same recovery path as pages.

## Read an attachment

`get_attachment` with `{"id": 7}` returns the attachment's details: `name`, `extension`, `uploaded_to` (the page ID), `external`, `order`, `created_by` and `updated_by`, timestamps, BookStack's `links.html` and `links.markdown` snippets, and `download_url`. A link attachment (`external: true`) adds `link`, its URL. A file attachment adds `size_bytes`, the size of the file.

A file too large to read is different. BookStack's API has no details-only read: its attachment read carries the whole file, base64-encoded, whether or not you want it. So the server stops reading a response once it is larger than a 1 MiB file needs (about 1.4 MB), rather than downloading every large file it is asked about. For such a file the details come from BookStack's attachment list instead: `size_bytes` and `links` are missing, `created_by` and `updated_by` are user IDs, and `size_note` says the file is larger than 1 MiB. A file only slightly over 1 MiB still fits and gets `size_bytes`.

To read the file itself, pass `{"id": 7, "include_content": true}`. The response adds `content`, the file base64-encoded, and `content_encoding: "base64"`. A file over 1 MiB is refused with an error giving its size, or saying it is larger than 1 MiB when it was too large to read; use `download_url` in a browser for those. Link attachments have no file content, so the option changes nothing for them.

**Changed default.** Earlier versions returned BookStack's whole record: `content` held the entire file for a file attachment, and the URL for a link attachment. To get a file's content now, pass `include_content: true`. A link's URL is in `link`, not `content`.

Without `include_content` the server still receives a file of up to 1 MiB from BookStack, and the first 1.4 MB or so of a larger one; it just does not pass them on. `download_url` is a BookStack web address and may require a browser login.

## Attach a file

For clients that can't send file bytes in a tool call, such as Claude with its code sandbox, an HTTP server can offer upload slots ([configuration](CONFIGURATION.md#file-upload-slots)):

1. `create_upload_slot` with `file_name` returns `upload_id` and a one-time `upload_url`.
2. Send the raw bytes to it: `curl -sS --fail -T report.pdf '<upload_url>'`. The response gives the byte count and SHA-256.
3. `create_file_attachment` with `uploaded_to` (a page ID) and `upload_id`, and optionally `name`, attaches it.

- The URL takes one PUT of raw bytes. A multipart form gets 415, a second PUT 409, and a file over the limit 413. A refused, interrupted or timed-out upload discards the slot; create another.
- Only the MCP session that created the slot, acting with the same BookStack credentials, can attach the file, and only once. Another session, a changed per-request credential, an expired slot and an unknown id all get the same "not found" answer.
- If BookStack refuses the attachment (any 4xx, 429 included), nothing was created and the slot can be used again until it expires. If the request times out or BookStack returns a 5xx, it may have been created, so the slot is discarded and the error says to check the page's attachments before uploading again. Attachments are never retried automatically.
- The upload URL is the only credential on the PUT, because the sandbox sends the file without the MCP session's headers. It expires with the slot and works once.

## Resources and prompts

| Resource template | Content |
|---|---|
| `bookstack://book/{id}` | Book metadata as JSON |
| `bookstack://page/{id}` | Markdown and page metadata; rendered HTML (`text/html`) when a WYSIWYG page's Markdown export is unavailable |

Both templates provide ID completion through search. They use the same BookStack access as tools.

| MCP prompt | Arguments | Workflow |
|---|---|---|
| `answer_from_wiki` | `question` | Search, read, answer with citations |
| `find_pages` | `topic` | Ranked search results with previews and URLs |
| `summarize_book` | `book` (name or ID) | Structured book summary with source links |
| `recent_changes` | Optional `days` (string, a whole number from 1 to 3650, default `"30"`) | Summarize recent updates |

Prompts return instructions for the assistant; they do not independently fetch all the content or enable writes. Resource and prompt menus depend on the client.
