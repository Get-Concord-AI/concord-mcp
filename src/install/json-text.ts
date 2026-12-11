/**
 * Parse JSON text read from a user-edited config file.
 *
 * `JSON.parse` rejects a leading byte order mark, and editors on Windows write
 * one by default: a file that is otherwise valid would read as corrupt, and
 * setup would refuse to touch it. One leading mark is removed; a U+FEFF
 * anywhere else is content.
 */
export function parseJsonText(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}
