/** Small shared helpers for rendering markdown artifacts. */

import { formatBlockText } from './markdown-blocks.js';

const EMPTY = '_None_';

// CommonMark §6.5 email autolink (backtick omitted so an autolink can never
// interact with inline code-span pairing in `blockText`).
const EMAIL_AUTOLINK =
  /<[a-zA-Z0-9.!#$%&'*+/=?^_{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/y;

/**
 * Collapse line breaks to single spaces. Agent-supplied text is rendered into
 * review artifacts, so a value must not be able to start a new heading, list,
 * or section of its own by carrying a newline.
 *
 * Splitting on the breaks and trimming each piece is linear in the input, unlike
 * a `\s*` around the break, which rescans a long run of spaces at every position.
 */
export function singleLine(value: string): string {
  return value
    .split(/[\r\n\u2028\u2029]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' ');
}

function oddLeadingBackslashes(text: string, index: number): boolean {
  let count = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b || // +
    code === 0x2d || // -
    code === 0x2e // .
  );
}

/**
 * True when `source` at `offset` starts a CommonMark §6.5 URI autolink
 * (`<scheme:...>`) or, when `allowSpace` is set for a pointy-bracketed link
 * destination (`[text](<scheme:...>)`), a URI with spaces up to `>`. Stops at
 * the first `<`, control char, or `` ` `` so repeated unclosed prefixes scan in
 * linear total time and never interfere with inline code-span pairing.
 */
function isUriAngleLink(source: string, offset: number, allowSpace: boolean): boolean {
  const firstCode = source.charCodeAt(offset + 1);
  if (!isAsciiLetter(firstCode)) return false;

  let cursor = offset + 2;
  const maxSchemeEnd = Math.min(source.length, offset + 1 + 32);
  while (cursor < maxSchemeEnd && isSchemeChar(source.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor - (offset + 1) < 2 || source[cursor] !== ':') return false;

  const minAllowedCode = allowSpace ? 0x20 : 0x21;
  for (cursor += 1; cursor < source.length; cursor += 1) {
    const ch = source[cursor];
    if (ch === '>' && !(allowSpace && oddLeadingBackslashes(source, cursor))) return true;
    if (ch === '<' || ch === '`') return false;
    const code = source.charCodeAt(cursor);
    if (code < minAllowedCode || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return false;
    }
  }
  return false;
}

/**
 * True when `<` at `offset` sits immediately in a Markdown link destination
 * position: `[text](<...>)` or `[label]: <...>`.
 */
function hasLinkDestinationPrefix(source: string, offset: number): boolean {
  let cursor = offset - 1;
  let sawNewline = false;
  while (cursor >= 0) {
    const ch = source[cursor];
    if (ch === ' ' || ch === '\t') {
      cursor -= 1;
      continue;
    }
    if (ch === '\n' && !sawNewline) {
      sawNewline = true;
      cursor -= 1;
      continue;
    }
    break;
  }
  if (cursor < 1) return false;
  return (source[cursor] === '(' || source[cursor] === ':') && source[cursor - 1] === ']';
}

function isAutolinkOrDestination(source: string, offset: number): boolean {
  if (isUriAngleLink(source, offset, hasLinkDestinationPrefix(source, offset))) {
    return true;
  }
  EMAIL_AUTOLINK.lastIndex = offset;
  return EMAIL_AUTOLINK.test(source);
}

/**
 * Keep an HTML tag in agent text from being rendered as markup, while leaving
 * CommonMark autolinks (`<https://...>`, `<user@example.com>`) and
 * angle-bracketed URI link destinations (`[docs](<https://example.com/a b>)`)
 * intact. When an odd number of backslashes already precedes `<`, CommonMark
 * already treats it as escaped; prepending another would reactivate the tag.
 */
function escapeTags(value: string): string {
  return value.replace(/<(?=[A-Za-z/!?])/g, (match, offset: number, source: string) =>
    oddLeadingBackslashes(source, offset) || isAutolinkOrDestination(source, offset)
      ? match
      : `\\${match}`,
  );
}

/**
 * Backslash-escape a leading character that would turn the text into a block of
 * its own (heading, quote, nested list, fence, rule, ordered list), so it stays
 * plain text inside the bullet that holds it.
 */
function escapeBlockStart(value: string): string {
  return value.replace(/^([#>+*=~`|-])/, '\\$1').replace(/^(\d{1,9})([.)])/, '$1\\$2');
}

/** One line of plain text that sits in the middle of a line: no new line, no tags. */
export function inlineText(value: string): string {
  return escapeTags(singleLine(value));
}

/** One line of plain text that starts a line or list item, and so cannot open a block. */
export function plainText(value: string): string {
  return escapeBlockStart(inlineText(value));
}

/**
 * Multi-line agent text that keeps its lines, lists and code, but cannot open a
 * section of the artifact or hide later sections: headings, heading underlines,
 * and raw HTML tags/comments outside code are escaped, and a code fence the
 * text leaves open is closed. Fenced and top-level indented code blocks are
 * kept verbatim.
 */
export function blockText(value: string): string {
  return formatBlockText(value, escapeTags, oddLeadingBackslashes);
}

/** Wrap text in an inline code span that no backtick inside it can close early. */
export function inlineCode(value: string): string {
  const text = singleLine(value);
  const longestRun = (text.match(/`+/g) ?? []).reduce(
    (longest, run) => Math.max(longest, run.length),
    0,
  );
  const fence = '`'.repeat(longestRun + 1);
  const padding = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${padding}${text}${padding}${fence}`;
}

/** Render items as a markdown bullet list, or a placeholder when empty. */
export function bulletList(items: readonly string[]): string {
  if (items.length === 0) {
    return EMPTY;
  }
  return items.map((item) => `- ${plainText(item)}`).join('\n');
}

/** Render items as a markdown bullet list with each item in inline code. */
export function codeBulletList(items: readonly string[]): string {
  if (items.length === 0) {
    return EMPTY;
  }
  return items.map((item) => `- ${inlineCode(item)}`).join('\n');
}
