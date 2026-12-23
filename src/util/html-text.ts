// Plain text from short HTML snippets, such as the previews BookStack's search API builds:
// the item's text escaped as HTML, with <strong> around each matched term.

// A Map, so a reference such as &valueOf; cannot reach an Object.prototype member.
const NAMED_REFERENCES = new Map<string, string>([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '],
]);

/**
 * Decodes HTML character references in one pass, so `&amp;lt;` becomes `&lt;`, not `<`.
 * Named references other than the common few, and invalid code points, are left as written.
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (reference, decimal, hex, name) => {
    if (name !== undefined) return NAMED_REFERENCES.get(name) ?? reference;
    const code = decimal !== undefined ? Number(decimal) : parseInt(hex, 16);
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : reference;
  });
}

// Characters kept after the first highlighted term when a snippet is cut, as many as
// BookStack's previews show around each match.
const MATCH_CONTEXT = 32;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Where the grapheme that holds text[index] starts and ends: a character as a reader sees
 * it, such as a letter with its accent marks, an emoji sequence joined by U+200D, or a flag.
 */
function graphemeAt(text: string, index: number): { start: number; end: number } {
  const segment = graphemes.segment(text).containing(index);
  return segment ? { start: segment.index, end: segment.index + segment.segment.length } : { start: index, end: index };
}

// An ellipsis already in the text: BookStack's own "..." where its preview skips text, or
// one the item's text holds.
const STARTS_WITH_ELLIPSIS = /^(?:\.\.\.|\u2026)/;
const ENDS_WITH_ELLIPSIS = /(?:\.\.\.|\u2026)$/;

/**
 * An HTML snippet as plain text, with where its first highlighted (<strong>) span falls in
 * that text. Tags are removed without adding a space, since highlighting can wrap part of a
 * word; the pattern cannot span a `<`, so a stray one costs no backtracking. Character
 * references are decoded between tags, and whitespace is collapsed.
 */
function readSnippet(html: string): { text: string; match?: { start: number; end: number } } {
  // Pieces are joined once at the end: reading the end of a string built by appending would
  // flatten it each time, which takes time in step with the square of its length.
  const pieces: string[] = [];
  let length = 0;
  let afterSpace = true;
  let start: number | undefined;
  let end: number | undefined;
  let from = 0;
  const append = (raw: string) => {
    let piece = decodeHtmlEntities(raw).replace(/\s+/g, ' ');
    if (afterSpace && piece.startsWith(' ')) piece = piece.slice(1);
    if (!piece) return;
    pieces.push(piece);
    length += piece.length;
    afterSpace = piece.endsWith(' ');
  };
  for (const tag of html.matchAll(/<[^<>]*>/g)) {
    append(html.slice(from, tag.index));
    from = tag.index + tag[0].length;
    if (end !== undefined) continue;
    if (start === undefined) {
      if (/^<strong\b/i.test(tag[0])) start = length;
    } else if (/^<\/strong\b/i.test(tag[0])) {
      // An empty span is no match; look for the next one.
      if (length > start) end = length;
      else start = undefined;
    }
  }
  append(html.slice(from));
  const text = pieces.join('').trimEnd();
  if (start === undefined || end === undefined) return { text };
  end = Math.min(end, text.length);
  return start < end ? { text, match: { start, end } } : { text };
}

/**
 * An HTML snippet as compact plain text: tags removed, character references decoded and
 * whitespace collapsed. Text longer than `maxChars` is cut to about that many characters,
 * at spaces when they are near and never inside a grapheme or a "...", with "..." marking
 * each cut unless the text kept already has an ellipsis there. A grapheme that holds all
 * the text kept, or the start of the first highlighted term, is cut between code points.
 *
 * The cut keeps the start of the text unless that would drop the first highlighted term, or
 * leave less than MATCH_CONTEXT characters after it. BookStack pads a preview before its
 * first match when little of the item's text follows that match, so the match can sit near
 * the end of a preview longer than `maxChars`; the text kept then ends after the match.
 */
export function htmlSnippetToText(html: string, maxChars: number): string {
  const { text, match } = readSnippet(html);
  if (text.length <= maxChars) return text;
  let from = 0;
  const keepTo = match ? Math.min(match.end + MATCH_CONTEXT, text.length) : 0;
  if (match && keepTo > maxChars) {
    from = Math.min(keepTo - maxChars, match.start);
    // Start at a word when one starts near.
    if (from > 0 && text[from - 1] !== ' ') {
      const space = text.indexOf(' ', from);
      if (space !== -1 && space < Math.min(match.start, from + maxChars * 0.25)) from = space + 1;
    }
    // Not inside a run of dots such as "...", which the mark would only lengthen.
    if (from > 0 && text[from - 1] === '.' && text[from] === '.') {
      let end = from;
      while (text[end] === '.') end++;
      if (end <= match.start) from = end;
    }
    // Nor inside a grapheme, unless the match starts inside it too.
    if (from > 0) {
      const grapheme = graphemeAt(text, from);
      if (grapheme.start < from) {
        if (grapheme.end <= match.start) from = grapheme.end;
        else if (isLowSurrogate(text.charCodeAt(from))) from++;
      }
    }
  }
  const limit = from + maxChars;
  let cut = text.length;
  if (limit < text.length) {
    cut = text.lastIndexOf(' ', limit);
    if (cut < from + maxChars * 0.75 || (match && cut < match.end)) cut = limit;
    // Do not split a grapheme.
    const grapheme = graphemeAt(text, cut);
    if (grapheme.start > from) cut = grapheme.start;
    else if (isHighSurrogate(text.charCodeAt(cut - 1))) cut--;
    // Nor a run of dots such as "...", which the mark would only lengthen.
    if (text[cut] === '.' && text[cut - 1] === '.') {
      let start = cut - 1;
      while (start > from && text[start - 1] === '.') start--;
      if (start > from && (!match || start >= match.end)) cut = start;
    }
  }
  const kept = text.slice(from, cut).trim();
  const before = from > 0 && !STARTS_WITH_ELLIPSIS.test(kept) ? '...' : '';
  const after = cut < text.length && !ENDS_WITH_ELLIPSIS.test(kept) ? '...' : '';
  return `${before}${kept}${after}`;
}
