import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const FENCE = /^\s*```/;
const HEADING = /^#{1,6}\s/;
const DETAILS = /^\s*<details[\s>]/;
const GUIDE_LINK = /\]\((\.\/docs\/[^)#]+)/g;

interface ReadmeShape {
  headings: number;
  details: number;
  codeFences: number;
  /** Targets of the `./docs/…` links, in document order (agent table, CLI notes). */
  guideLinks: string[];
}

function readmeShape(file: string): ReadmeShape {
  const lines = readFileSync(resolve(repoRoot, file), 'utf8').split(/\r?\n/);
  const shape: ReadmeShape = { headings: 0, details: 0, codeFences: 0, guideLinks: [] };
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) {
      shape.codeFences += 1;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (HEADING.test(line)) shape.headings += 1;
    if (DETAILS.test(line)) shape.details += 1;
    for (const match of line.matchAll(GUIDE_LINK)) {
      const target = match[1];
      if (target !== undefined) shape.guideLinks.push(target);
    }
  }
  return shape;
}

const translations = readdirSync(repoRoot)
  .filter((name) => /^README\.[A-Za-z0-9-]+\.md$/.test(name))
  .sort();

describe('README translations stay in sync with README.md', () => {
  const english = readmeShape('README.md');

  it('finds the translated READMEs', () => {
    expect(translations.length).toBeGreaterThanOrEqual(9);
  });

  describe.each(translations)('%s', (file) => {
    const translated = readmeShape(file);

    it('has the same headings', () => {
      expect(translated.headings).toBe(english.headings);
    });

    it('has the same collapsible <details> blocks', () => {
      expect(translated.details).toBe(english.details);
    });

    it('has the same code fences', () => {
      expect(translated.codeFences).toBe(english.codeFences);
    });

    it('links the same integration guides in the same order', () => {
      expect(translated.guideLinks).toEqual(english.guideLinks);
    });
  });
});
