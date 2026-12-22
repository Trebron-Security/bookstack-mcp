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

/**
 * An HTML snippet as compact plain text: tags removed, character references decoded and
 * whitespace collapsed. Text longer than `maxChars` is cut, at a space when one is near the
 * limit, and ends with "...".
 *
 * Tags are removed without adding a space, since highlighting can wrap part of a word. The
 * pattern cannot span a `<`, so a stray one costs no backtracking.
 */
export function htmlSnippetToText(html: string, maxChars: number): string {
  const text = decodeHtmlEntities(html.replace(/<[^<>]*>/g, '')).replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  let cut = text.lastIndexOf(' ', maxChars);
  if (cut < maxChars * 0.75) cut = maxChars;
  // Do not split a character outside the Basic Multilingual Plane.
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return `${text.slice(0, cut).trimEnd()}...`;
}
