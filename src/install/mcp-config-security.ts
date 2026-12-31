import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { MAX_SCAN_FILE_BYTES, scanAgentConfigFiles, type VirtualFile } from 'agent-config-guard';

const MCP_SECURITY_TARGETS = [
  ['.mcp.json'],
  ['.cursor', 'mcp.json'],
  ['.agents', 'mcp_config.json'],
  ['.github', 'mcp.json'],
  ['.kiro', 'settings', 'mcp.json'],
  ['.junie', 'mcp', 'mcp.json'],
  ['.qwen', 'settings.json'],
  ['.gemini', 'settings.json'],
  ['.grok', 'config.toml'],
] as const;

export interface McpConfigSecurityStatus {
  readonly summary: string;
  readonly healthy: boolean;
}

/** Inspect project-scoped MCP client configs for hardcoded secrets or command hazards. */
export function inspectMcpConfigSecurity(repoRoot: string): McpConfigSecurityStatus {
  const files: VirtualFile[] = [];
  const unreadable: string[] = [];

  for (const segments of MCP_SECURITY_TARGETS) {
    const posixPath = segments.join('/');
    const fullPath = join(repoRoot, ...segments);
    if (!existsSync(fullPath)) {
      continue;
    }
    try {
      const info = statSync(fullPath);
      if (!info.isFile()) {
        unreadable.push(`unreadable -> ${posixPath}`);
        continue;
      }
      if (info.size > MAX_SCAN_FILE_BYTES) {
        unreadable.push(`unscanned (file too large) -> ${posixPath}`);
        continue;
      }
      files.push({
        path: posixPath,
        content: readFileSync(fullPath, 'utf8'),
      });
    } catch {
      unreadable.push(`unreadable -> ${posixPath}`);
    }
  }

  const result = scanAgentConfigFiles(files, { checkOpsec: false }, repoRoot);
  const findingSummaries = result.findings.map((finding) => {
    const prefix = finding.severity === 'error' ? '' : `${finding.severity} `;
    return `${prefix}${finding.ruleId} -> ${finding.file}:${String(finding.span.startLine)}`;
  });
  const issues = [...unreadable, ...findingSummaries];

  return {
    summary: issues.length === 0 ? 'ok' : issues.join('; '),
    healthy: unreadable.length === 0 && result.passed,
  };
}
