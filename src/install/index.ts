import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { upsertBlock } from './block.js';
import {
  ANTIGRAVITY_INSTRUCTIONS,
  ANTIGRAVITY_RULE_HEADER,
  CONCORD_INSTRUCTIONS,
  CURSOR_MDC_HEADER,
  KIRO_INSTRUCTIONS,
  KIRO_STEERING_HEADER,
} from './instructions.js';

interface InstallTarget {
  /** Path relative to the repo root. */
  relPath: string;
  /** Seed content used only when the file does not yet exist. */
  header?: string;
  /** Custom instructions content instead of generic CONCORD_INSTRUCTIONS. */
  instructions?: string;
  /**
   * Files whose existing rules are carried into this file when it is created
   * fresh. Junie stops reading the root AGENTS.md and .junie/playbook.md once
   * .junie/AGENTS.md exists, so those rules must be preserved.
   */
  seedFrom?: readonly string[];
}

const TARGETS: readonly InstallTarget[] = [
  { relPath: 'CLAUDE.md' },
  { relPath: 'AGENTS.md' },
  { relPath: join('.codex', 'concord.md') },
  { relPath: join('.cursor', 'rules', 'concord.mdc'), header: CURSOR_MDC_HEADER },
  { relPath: join('.github', 'copilot-instructions.md') },
  {
    relPath: join('.agents', 'rules', 'concord.md'),
    header: ANTIGRAVITY_RULE_HEADER,
    instructions: ANTIGRAVITY_INSTRUCTIONS,
  },
  {
    relPath: join('.kiro', 'steering', 'concord.md'),
    header: KIRO_STEERING_HEADER,
    instructions: KIRO_INSTRUCTIONS,
  },
  {
    relPath: join('.junie', 'AGENTS.md'),
    seedFrom: ['AGENTS.md', join('.junie', 'playbook.md')],
  },
];

function seedContent(target: InstallTarget, seeds: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  for (const source of target.seedFrom ?? []) {
    const content = seeds.get(source);
    if (content !== undefined) parts.push(content.trimEnd());
  }
  return parts.length > 0 ? `${parts.join('\n\n')}\n\n` : '';
}

function writeTarget(
  repoRoot: string,
  target: InstallTarget,
  seeds: ReadonlyMap<string, string>,
): string {
  const fullPath = join(repoRoot, target.relPath);
  const existing = existsSync(fullPath)
    ? readFileSync(fullPath, 'utf8')
    : seedContent(target, seeds) + (target.header ?? '');
  const updated = upsertBlock(existing, target.instructions ?? CONCORD_INSTRUCTIONS);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, updated);
  return target.relPath;
}

/**
 * Write (or idempotently update) Concord's instructions into every supported
 * client config, preserving any existing content. Returns the relative paths
 * written.
 */
export function installConcord(repoRoot: string): string[] {
  const seeds = new Map<string, string>();
  for (const target of TARGETS) {
    for (const source of target.seedFrom ?? []) {
      if (seeds.has(source)) continue;
      const fullPath = join(repoRoot, source);
      if (existsSync(fullPath)) seeds.set(source, readFileSync(fullPath, 'utf8'));
    }
  }
  return TARGETS.map((target) => writeTarget(repoRoot, target, seeds));
}
