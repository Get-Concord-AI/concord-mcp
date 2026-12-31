import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { stripBom } from '../config/text.js';
import { codexHome } from './codex-config.js';
import { isJsonObject } from './jsonc-edit.js';
import { jsonObjectSchema, type JsonValue } from './json-value.js';

function importedCursorHook(value: JsonValue): boolean {
  return (
    isJsonObject(value) &&
    value['type'] === 'command' &&
    typeof value['command'] === 'string' &&
    /(?:^|[ /\\"])get-concord-ai\.concord-relay[/\\]cursor-hook\.mjs"?\s+(?:session-start|session-end|stop)\s*$/u.test(
      value['command'],
    )
  );
}

/** Remove only the imported Concord Cursor commands, not other hooks or matchers. */
export function removeImportedCursorHooks(env: NodeJS.ProcessEnv): string | undefined {
  const path = join(codexHome(env), 'hooks.json');
  if (!existsSync(path)) return undefined;
  try {
    return cleanImportedCursorHooks(path);
  } catch {
    // An optional migration must not block setup or unrelated doctor repairs.
    process.stderr.write(
      `Could not remove imported Cursor hooks from ${path}: invalid or inaccessible hooks configuration.\n`,
    );
    return undefined;
  }
}

function cleanImportedCursorHooks(path: string): string | undefined {
  const config = jsonObjectSchema.parse(JSON.parse(stripBom(readFileSync(path, 'utf8'))));
  const hooks = config['hooks'];
  if (!isJsonObject(hooks)) return undefined;
  const original = JSON.stringify(config);
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    hooks[event] = groups.flatMap((group) => {
      if (!isJsonObject(group) || !Array.isArray(group['hooks'])) return [group];
      const kept = group['hooks'].filter((hook) => !importedCursorHook(hook));
      if (kept.length === group['hooks'].length) return [group];
      return kept.length === 0 ? [] : [{ ...group, hooks: kept }];
    });
  }
  if (JSON.stringify(config) === original) return undefined;
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}
