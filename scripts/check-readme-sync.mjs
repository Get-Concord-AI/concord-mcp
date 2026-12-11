#!/usr/bin/env node
// Keeps the translated READMEs structurally in step with the English one.
//
// Each translation is a full copy of README.md in another language, so its
// headings, code blocks, images and language links must line up with the
// source. Text differs; structure must not. Run after editing README.md:
//
//   node scripts/check-readme-sync.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(new URL('.', import.meta.url).pathname, '..');
const SOURCE = 'README.md';

const read = (name) => readFileSync(join(root, name), 'utf8');

function structure(text, name) {
  const fences = (text.match(/^```/gm) ?? []).length;
  return {
    name,
    h2: (text.match(/^## /gm) ?? []).length,
    h3: (text.match(/^### /gm) ?? []).length,
    fences,
    images: (text.match(/!\[[^\]]*\]\(/g) ?? []).length,
    readmeLinks: new Set(
      [
        ...text.matchAll(/\]\(\.?\/?(README[^)\s]*\.md)\)/g),
        ...text.matchAll(/href="\.?\/?(README[^"]*?\.md)"/g),
      ].map((match) => match[1]),
    ),
  };
}

const translations = readdirSync(root)
  .filter((name) => /^README\.[^/]+\.md$/u.test(name))
  .sort();
const source = structure(read(SOURCE), SOURCE);
const problems = [];
if (source.fences % 2 !== 0) problems.push(`${SOURCE}: odd number of \`\`\` fence lines`);

for (const name of translations) {
  const translated = structure(read(name), name);
  for (const field of ['h2', 'h3', 'fences', 'images']) {
    if (translated[field] !== source[field]) {
      problems.push(
        `${name}: ${field} {${translated[field]}} does not match ${SOURCE} {${source[field]}}`,
      );
    }
  }
  const missing = [...source.readmeLinks].filter((link) => !translated.readmeLinks.has(link));
  if (missing.length > 0) {
    problems.push(`${name}: language list is missing ${missing.join(', ')}`);
  }
}

if (problems.length > 0) {
  console.error('README translations are out of sync with README.md:');
  for (const problem of problems) console.error(`  ${problem}`);
  console.error('Update every translation when README.md changes; see CONTRIBUTING.md.');
  process.exitCode = 1;
} else {
  console.log(`README translations match ${SOURCE} (${translations.length} files).`);
}
