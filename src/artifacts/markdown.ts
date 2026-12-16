/** Small shared helpers for rendering markdown artifacts. */

const EMPTY = '_None_';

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

/** Keep an HTML tag in agent text from being rendered as markup. */
function escapeTags(value: string): string {
  return value.replace(/<(?=[A-Za-z/!?])/g, '\\<');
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

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/u;
const HEADING_LINE = /^( {0,3})(#{1,6})(?=\s|$)/u;
const UNDERLINE_LINE = /^( {0,3})([=-])(?=\2*\s*$)/u;

/**
 * Multi-line agent text that keeps its lines, lists and code, but cannot open a
 * section of the artifact: a heading or a heading underline is escaped, and a code
 * fence the text leaves open is closed, so the sections after it still render.
 * Lines inside a fence are code and are kept exactly.
 */
export function blockText(value: string): string {
  let fence: { char: string; length: number } | undefined;
  const lines = value.split(/\r?\n/u).map((line) => {
    const marker = FENCE_OPEN.exec(line)?.[1];
    if (fence !== undefined) {
      const closes =
        marker !== undefined &&
        marker.startsWith(fence.char) &&
        marker.length >= fence.length &&
        line.trim() === marker;
      if (closes) fence = undefined;
      return line;
    }
    if (marker !== undefined) {
      fence = { char: marker.charAt(0), length: marker.length };
      return line;
    }
    return line.replace(HEADING_LINE, '$1\\$2').replace(UNDERLINE_LINE, '$1\\$2');
  });
  if (fence !== undefined) lines.push(fence.char.repeat(fence.length));
  return lines.join('\n');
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
