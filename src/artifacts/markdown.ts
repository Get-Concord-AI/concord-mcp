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

function oddLeadingBackslashes(text: string, index: number): boolean {
  let count = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

/**
 * Keep an HTML tag in agent text from being rendered as markup. When an odd
 * number of backslashes already precedes `<`, CommonMark already treats the `<`
 * as escaped; prepending another backslash would pair them into a literal
 * backslash and reactivate the tag.
 */
function escapeTags(value: string): string {
  return value.replace(/<(?=[A-Za-z/!?])/g, (match, offset: number, source: string) =>
    oddLeadingBackslashes(source, offset) ? match : `\\${match}`,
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

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const HEADING_LINE = /^( {0,3})(#{1,6})(?=\s|$)/u;
const UNDERLINE_LINE = /^( {0,3})([=-])(?=\2*\s*$)/u;
const BLANK_LINE = /^[ \t]*$/u;
const INDENTED_CODE_LINE = /^(?: {4}| {0,3}\t)/u;
const LIST_ITEM_START = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/u;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
// CommonMark §4.6 HTML block types 1–6 can interrupt a paragraph before inline
// code spans are parsed, so any line opening one must be escaped up front.
const HTML_BLOCK_TAGS =
  'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|' +
  'dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|' +
  'h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|' +
  'optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|' +
  'textarea|tfoot|th|thead|title|tr|track|ul';
const HTML_BLOCK_OPEN = new RegExp(
  `^(<(?:!--|\\?|![A-Za-z]|!\\[CDATA\\[|/?(?:${HTML_BLOCK_TAGS})(?=\\s|/?>|$)))`,
  'iu',
);

interface BacktickRun {
  readonly start: number;
  readonly end: number;
}

function columnAt(line: string, endOffset: number): number {
  let columns = 0;
  for (let index = 0; index < endOffset; index += 1) {
    columns += line[index] === '\t' ? 4 - (columns % 4) : 1;
  }
  return columns;
}

function leadingColumns(text: string, startColumn = 0): number {
  let columns = startColumn;
  for (const char of text) {
    if (char === ' ') columns += 1;
    else if (char === '\t') columns += 4 - (columns % 4);
    else break;
  }
  return columns - startColumn;
}

/**
 * Column where a list item's content begins (CommonMark §5.2), or `undefined`
 * when `line` does not start a list item.
 */
function listItemContentColumn(line: string): number | undefined {
  const match = /^( {0,3}(?:[-+*]|\d{1,9}[.)]))([ \t]*)(.*)$/u.exec(line);
  if (match === null) return undefined;
  const marker = match[1] ?? '';
  const spaces = match[2] ?? '';
  const rest = match[3] ?? '';
  if (spaces === '' && rest !== '') return undefined;
  const markerColumns = marker.length;
  const spaceColumns = leadingColumns(spaces, markerColumns);
  if (rest === '' || spaceColumns >= 5) return markerColumns + 1;
  return markerColumns + spaceColumns;
}

function escapeHtmlBlockStart(line: string, inList: boolean): string {
  let offset = 0;
  let quoted = false;
  for (;;) {
    const match = /^ {0,3}> ?/u.exec(line.slice(offset));
    if (match === null) break;
    quoted = true;
    offset += match[0].length;
  }
  const listMatch = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/u.exec(line.slice(offset));
  if (listMatch !== null) {
    offset += listMatch[0].length;
  }
  const indentMatch = /^[ \t]*/u.exec(line.slice(offset));
  const indentText = indentMatch?.[0] ?? '';
  const indentColumns = leadingColumns(indentText, columnAt(line, offset));
  const canStartHtmlBlock = listMatch !== null || (!quoted && inList) || indentColumns <= 3;
  if (!canStartHtmlBlock) return line;
  const tagOffset = offset + indentText.length;
  if (!HTML_BLOCK_OPEN.test(line.slice(tagOffset))) return line;
  return `${line.slice(0, tagOffset)}\\${line.slice(tagOffset)}`;
}

function stripBlockquotes(line: string): { depth: number; content: string } {
  let depth = 0;
  let content = line;
  for (;;) {
    const match = /^ {0,3}> ?/u.exec(content);
    if (match === null) break;
    depth += 1;
    content = content.slice(match[0].length);
  }
  return { depth, content };
}

/**
 * Escape HTML tags in a paragraph outside matched inline code spans (including
 * multiline code spans within the same paragraph). Indexed by backtick-run
 * length so adversarial inputs stay linear in length, honoring CommonMark's
 * rule that an escaped leading backtick cannot open a code span while
 * backslashes inside a code span are literal.
 */
function escapeTagsOutsideCode(text: string): string {
  if (!text.includes('<')) return text;
  if (!text.includes('`')) return escapeTags(text);

  const runs: BacktickRun[] = [];
  const closersByLength = new Map<number, number[]>();
  let index = 0;
  while (index < text.length) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    const start = index;
    while (index < text.length && text[index] === '`') index += 1;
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
    const escapedFirst = oddLeadingBackslashes(text, run.start);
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

    output += escapeTags(text.slice(cursor, openStart));
    output += text.slice(openStart, closer.end);
    cursor = closer.end;
    runIndex = closerRunIndex;
  }

  output += escapeTags(text.slice(cursor));
  return output;
}

/**
 * Multi-line agent text that keeps its lines, lists and code, but cannot open a
 * section of the artifact or hide later sections: headings, heading underlines,
 * and raw HTML tags/comments outside code are escaped, and a code fence the
 * text leaves open is closed. Fenced and top-level indented code blocks are
 * kept verbatim.
 */
export function blockText(value: string): string {
  let fence: { char: string; length: number } | undefined;
  const output: string[] = [];
  const paragraph: string[] = [];
  let paragraphQuoteDepth = 0;
  let listIndent: number | undefined;

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    output.push(escapeTagsOutsideCode(paragraph.join('\n')));
    paragraph.length = 0;
    paragraphQuoteDepth = 0;
  };

  for (const line of value.split(/\r\n|[\r\n\u2028\u2029]/u)) {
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
      output.push(line);
      continue;
    }
    // CommonMark §4.5: a backtick fence info string cannot contain backticks.
    if (marker !== undefined && !(marker.startsWith('`') && rest.includes('`'))) {
      flushParagraph();
      listIndent = undefined;
      fence = { char: marker.charAt(0), length: marker.length };
      output.push(line);
      continue;
    }
    if (BLANK_LINE.test(line)) {
      flushParagraph();
      output.push(line);
      continue;
    }
    if (paragraph.length === 0 && listIndent !== undefined) {
      const nextListIndent = listItemContentColumn(line);
      if (nextListIndent !== undefined) {
        listIndent = Math.min(listIndent, nextListIndent);
      } else if (leadingColumns(line) < listIndent) {
        listIndent = undefined;
      }
    }
    // CommonMark §4.4: top-level indented code blocks cannot interrupt a paragraph,
    // and lines indented inside an open list belong to that list rather than code.
    if (paragraph.length === 0 && listIndent === undefined && INDENTED_CODE_LINE.test(line)) {
      output.push(line);
      continue;
    }

    const headingSafe = line.replace(HEADING_LINE, '$1\\$2').replace(UNDERLINE_LINE, '$1\\$2');
    const { depth: quoteDepth, content } = stripBlockquotes(headingSafe);
    if (quoteDepth === 0) {
      const startedListIndent = listItemContentColumn(headingSafe);
      if (startedListIndent !== undefined) {
        listIndent =
          listIndent === undefined ? startedListIndent : Math.min(listIndent, startedListIndent);
      }
    } else {
      listIndent = undefined;
    }

    if ((quoteDepth > 0 && BLANK_LINE.test(content)) || THEMATIC_BREAK.test(content)) {
      flushParagraph();
      if (THEMATIC_BREAK.test(content) && quoteDepth === 0) {
        listIndent = undefined;
      }
      output.push(headingSafe);
      continue;
    }

    const safeLine = escapeHtmlBlockStart(headingSafe, listIndent !== undefined);
    if (
      paragraph.length > 0 &&
      (quoteDepth > paragraphQuoteDepth || LIST_ITEM_START.test(content))
    ) {
      flushParagraph();
    }
    if (paragraph.length === 0) {
      paragraphQuoteDepth = quoteDepth;
    }
    paragraph.push(safeLine);
  }

  flushParagraph();
  if (fence !== undefined) output.push(fence.char.repeat(fence.length));
  return output.join('\n');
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
