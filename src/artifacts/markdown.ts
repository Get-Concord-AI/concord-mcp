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

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const HEADING_LINE = /^( {0,3})(#{1,6})(?=\s|$)/u;
const UNDERLINE_LINE = /^( {0,3})([=-])(?=\2*\s*$)/u;

interface BacktickRun {
  readonly start: number;
  readonly end: number;
}

function oddLeadingBackslashes(line: string, index: number): boolean {
  let count = 0;
  for (let cursor = index - 1; cursor >= 0 && line[cursor] === '\\'; cursor -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

/**
 * Escape HTML tags on a non-fenced line outside matched inline code spans.
 * Indexed by backtick-run length so adversarial inputs stay linear in length,
 * honoring CommonMark's rule that an escaped leading backtick cannot open a
 * code span while backslashes inside a code span are literal.
 */
function escapeTagsOutsideCode(line: string): string {
  if (!line.includes('<')) return line;
  if (!line.includes('`')) return escapeTags(line);

  const runs: BacktickRun[] = [];
  const closersByLength = new Map<number, number[]>();
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1;
      continue;
    }
    const start = index;
    while (index < line.length && line[index] === '`') index += 1;
    const runIndex = runs.length;
    runs.push({ start, end: index });
    const length = index - start;
    const list = closersByLength.get(length);
    if (list === undefined) closersByLength.set(length, [runIndex]);
    else list.push(runIndex);
  }

  const nextCloser = new Map<number, number>();
  let output = '';
  let cursor = 0;

  for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
    const run = runs[runIndex];
    if (run === undefined || run.start < cursor) continue;
    const escapedFirst = oddLeadingBackslashes(line, run.start);
    const openStart = escapedFirst ? run.start + 1 : run.start;
    const openLength = run.end - openStart;
    if (openLength === 0) continue;

    const candidates = closersByLength.get(openLength);
    if (candidates === undefined) continue;
    let position = nextCloser.get(openLength) ?? 0;
    while (position < candidates.length) {
      const candidateIndex = candidates[position];
      if (candidateIndex !== undefined && candidateIndex > runIndex) break;
      position += 1;
    }
    nextCloser.set(openLength, position);
    const closerRunIndex = candidates[position];
    if (closerRunIndex === undefined) continue;
    const closer = runs[closerRunIndex];
    if (closer === undefined) continue;

    output += escapeTags(line.slice(cursor, openStart));
    output += line.slice(openStart, closer.end);
    cursor = closer.end;
    runIndex = closerRunIndex;
  }

  output += escapeTags(line.slice(cursor));
  return output;
}

/**
 * Multi-line agent text that keeps its lines, lists and code, but cannot open a
 * section of the artifact or hide later sections: headings, heading underlines,
 * and raw HTML tags/comments outside code are escaped, and a code fence the
 * text leaves open is closed. Lines inside a fence are code and are kept
 * verbatim.
 */
export function blockText(value: string): string {
  let fence: { char: string; length: number } | undefined;
  const lines = value.split(/\r\n|[\r\n\u2028\u2029]/u).map((line) => {
    const match = FENCE_OPEN.exec(line);
    const marker = match?.[1];
    const rest = match?.[2] ?? '';
    if (fence !== undefined) {
      const closes =
        marker !== undefined &&
        marker.startsWith(fence.char) &&
        marker.length >= fence.length &&
        rest.trim() === '';
      if (closes) fence = undefined;
      return line;
    }
    // CommonMark §4.5: a backtick fence info string cannot contain backticks.
    if (marker !== undefined && !(marker.startsWith('`') && rest.includes('`'))) {
      fence = { char: marker.charAt(0), length: marker.length };
      return line;
    }
    return escapeTagsOutsideCode(
      line.replace(HEADING_LINE, '$1\\$2').replace(UNDERLINE_LINE, '$1\\$2'),
    );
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
