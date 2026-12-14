/**
 * Remove a UTF-8 byte order mark from text read from disk.
 *
 * `readFileSync(..., 'utf8')` keeps a BOM, and `JSON.parse` rejects it: a
 * config or credentials file saved by an editor that writes one (Notepad,
 * PowerShell 5's `Out-File`) would otherwise read as corrupt. Only a single
 * leading mark is removed; a U+FEFF inside the text is content.
 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
