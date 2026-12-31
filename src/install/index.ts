import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { clientSelected } from '../domain/setup-clients.js';
import type { HarnessName } from '../domain/harness-config.js';
import { upsertBlock } from './block.js';
import {
  ANTIGRAVITY_INSTRUCTIONS,
  ANTIGRAVITY_RULE_HEADER,
  CLINE_INSTRUCTIONS,
  CONCORD_INSTRUCTIONS,
  CURSOR_MDC_HEADER,
  KIRO_INSTRUCTIONS,
  KIRO_STEERING_HEADER,
} from './instructions.js';

interface InstallTarget {
  /** Path relative to the repo root. */
  relPath: string;
  /** Clients that read this file. A shared file is written when any of them is selected. */
  harnesses: readonly HarnessName[];
  /** Seed content used only when the file does not yet exist. */
  header?: string;
  /** Custom instructions content instead of generic CONCORD_INSTRUCTIONS. */
  instructions?: string;
}

const TARGETS: readonly InstallTarget[] = [
  { relPath: 'CLAUDE.md', harnesses: ['claude-code'] },
  // Written whenever repository instructions are written. More clients than
  // the ones named here read the repo AGENTS.md, so --clients does not drop it.
  {
    relPath: 'AGENTS.md',
    harnesses: ['codex', 'antigravity', 'amp', 'deepseek', 'devin', 'qwen'],
  },
  { relPath: join('.codex', 'concord.md'), harnesses: ['codex'] },
  {
    relPath: join('.cursor', 'rules', 'concord.mdc'),
    harnesses: ['cursor'],
    header: CURSOR_MDC_HEADER,
  },
  { relPath: join('.github', 'copilot-instructions.md'), harnesses: ['copilot-cli'] },
  {
    relPath: join('.agents', 'rules', 'concord.md'),
    harnesses: ['antigravity'],
    header: ANTIGRAVITY_RULE_HEADER,
    instructions: ANTIGRAVITY_INSTRUCTIONS,
  },
  {
    relPath: join('.kiro', 'steering', 'concord.md'),
    harnesses: ['kiro'],
    header: KIRO_STEERING_HEADER,
    instructions: KIRO_INSTRUCTIONS,
  },
  // Cline reads rules from both `.clinerules/` and `.cline/rules/`; writing
  // the same block to both would show the model the rules twice. installConcord
  // picks the layout the repo already uses, defaulting to the current one.
];

const CLINE_RULES_TARGET = join('.cline', 'rules', 'concord.md');
const CLINE_RULES_LEGACY_TARGET = join('.clinerules', 'concord.md');

function writeTarget(repoRoot: string, target: InstallTarget): string {
  const fullPath = join(repoRoot, target.relPath);
  const existing = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : (target.header ?? '');
  const updated = upsertBlock(existing, target.instructions ?? CONCORD_INSTRUCTIONS);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, updated);
  return target.relPath;
}

/**
 * Write (or idempotently update) Concord's instructions into every supported
 * client config, preserving any existing content. Returns the relative paths
 * written. `clients` limits that to the named harnesses, except `AGENTS.md`,
 * which is always written. Omitting a client leaves a file that is already
 * there untouched. Undefined keeps every target.
 */
export function installConcord(repoRoot: string, clients?: ReadonlySet<HarnessName>): string[] {
  const targets = TARGETS.filter(
    (target) => target.relPath === 'AGENTS.md' || clientSelected(clients, target.harnesses),
  );
  if (!clientSelected(clients, 'cline')) {
    return targets.map((target) => writeTarget(repoRoot, target));
  }
  // A single-file `.clinerules` cannot also be the `.clinerules/` directory:
  // merge the managed block into the file itself rather than failing setup.
  const legacyRules = join(repoRoot, '.clinerules');
  const clineRulesIsFile = existsSync(legacyRules) && !statSync(legacyRules).isDirectory();
  // Honor a repo already on the legacy `.clinerules/` directory; everywhere
  // else gets the current `.cline/rules/` layout only, so no Cline version
  // sees the managed block twice.
  const clineRulesIsDir = existsSync(legacyRules) && statSync(legacyRules).isDirectory();
  const clineRulesTarget: InstallTarget = clineRulesIsFile
    ? { relPath: '.clinerules', harnesses: ['cline'], instructions: CLINE_INSTRUCTIONS }
    : clineRulesIsDir && !existsSync(join(repoRoot, '.cline', 'rules'))
      ? {
          relPath: CLINE_RULES_LEGACY_TARGET,
          harnesses: ['cline'],
          instructions: CLINE_INSTRUCTIONS,
        }
      : {
          relPath: CLINE_RULES_TARGET,
          harnesses: ['cline'],
          instructions: CLINE_INSTRUCTIONS,
        };
  return [...targets, clineRulesTarget].map((target) => writeTarget(repoRoot, target));
}
