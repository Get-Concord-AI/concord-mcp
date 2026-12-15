/** Small shared helpers for rendering markdown artifacts. */

const EMPTY = '_None_';

/**
 * Collapse line breaks to single spaces. Agent-supplied text is rendered into
 * review artifacts, so a value must not be able to start a new heading, list,
 * or section of its own by carrying a newline.
 */
export function singleLine(value: string): string {
  return value.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ').trim();
}

/** Wrap text in an inline code span that no backtick inside it can close early. */
export function inlineCode(value: string): string {
  const text = singleLine(value);
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const padding = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${padding}${text}${padding}${fence}`;
}

/** Render items as a markdown bullet list, or a placeholder when empty. */
export function bulletList(items: readonly string[]): string {
  if (items.length === 0) {
    return EMPTY;
  }
  return items.map((item) => `- ${singleLine(item)}`).join('\n');
}

/** Render items as a markdown bullet list with each item in inline code. */
export function codeBulletList(items: readonly string[]): string {
  if (items.length === 0) {
    return EMPTY;
  }
  return items.map((item) => `- ${inlineCode(item)}`).join('\n');
}
