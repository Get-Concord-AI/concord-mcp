import { describe, expect, it } from 'vitest';

import { nonIdleMonitorProviders, supportsMonitorDelivery } from '../../src/domain/delivery.js';
import {
  HARNESS_CONFIGS,
  configuredMonitorCapabilityFor,
  harnessNames,
  renderHarnessMonitorInstructions,
} from '../../src/domain/harness-config.js';

describe('harness configuration', () => {
  it('keeps Amp delivery busy-only until idle wake-up is verified', () => {
    expect(HARNESS_CONFIGS.amp.defaultCapability.reach).toEqual(['busy']);
    expect(configuredMonitorCapabilityFor('amp').reach).toEqual(['busy']);
    expect(HARNESS_CONFIGS.amp.monitor).toMatchObject({ background: false, verified: false });
  });
  it('keeps DeepSeek inbox delivery busy-only even when a monitor is requested', () => {
    expect(HARNESS_CONFIGS.deepseek.defaultCapability.reach).toEqual(['busy']);
    expect(configuredMonitorCapabilityFor('deepseek').reach).toEqual(['busy']);
    expect(HARNESS_CONFIGS.deepseek.monitor).toMatchObject({ background: false, verified: false });
  });
  it('names the harnesses whose installed hooks deliver messages mid-turn', () => {
    const midTurn = Object.values(HARNESS_CONFIGS)
      .filter((config) => config.midTurnDelivery)
      .map((config) => config.name);
    expect(midTurn).toEqual([
      'claude-code',
      'codex',
      'gemini',
      'grok',
      'antigravity',
      'copilot-cli',
      'devin',
      'vibe',
    ]);
  });
  it('defines every supported harness in one catalog', () => {
    expect(Object.keys(HARNESS_CONFIGS)).toEqual(harnessNames);
  });

  it('gives each verified monitor idle reachability', () => {
    for (const config of Object.values(HARNESS_CONFIGS)) {
      if (!config.monitor.verified) continue;
      expect(configuredMonitorCapabilityFor(config.name).reach).toContain('idle');
    }
  });

  it('uses harness-owned background execution for Cursor, Gemini, and Grok', () => {
    expect(HARNESS_CONFIGS.cursor.monitor).toMatchObject({
      lifecycle: 'one-shot',
      background: true,
      command: 'concord inbox watch --agent <agent-id> --provider cursor --once',
    });
    expect(HARNESS_CONFIGS.gemini.monitor).toMatchObject({
      lifecycle: 'one-shot',
      completion: 'shell-inject',
      background: true,
    });
    expect(HARNESS_CONFIGS.grok.monitor).toMatchObject({
      lifecycle: 'persistent',
      background: true,
      command: 'concord inbox watch --agent <agent-id> --provider grok',
    });
  });

  it('does not mistake a bare Codex background terminal for idle delivery', () => {
    expect(HARNESS_CONFIGS.codex.monitor.backgroundShell).toEqual({
      supported: true,
      completionStartsTurn: false,
    });
    expect(HARNESS_CONFIGS.codex.monitor.lifecycle).toBe('managed');
    expect(HARNESS_CONFIGS.codex.monitor.completion).toBe('controller');
  });

  it('documents Devin busy-turn hook delivery without idle shell wake-up', () => {
    expect(HARNESS_CONFIGS.devin.monitor).toMatchObject({
      background: false,
      verified: false,
      backgroundShell: { supported: true, completionStartsTurn: false },
    });
    expect(HARNESS_CONFIGS.devin.installedDetail).toContain('after tool calls');
    expect(HARNESS_CONFIGS.devin.installedDetail).toContain('before stop');
    expect(HARNESS_CONFIGS.devin.installedDetail).toContain('cannot wake an idle session');
  });

  it('derives monitor delivery support from idle reachability in HARNESS_CONFIGS', () => {
    expect(supportsMonitorDelivery('devin')).toBe(false);
    expect(supportsMonitorDelivery('hermes')).toBe(false);
    expect(supportsMonitorDelivery('antigravity')).toBe(true);
    expect(supportsMonitorDelivery('grok')).toBe(true);
    expect(supportsMonitorDelivery('claude-code')).toBe(true);
    expect(supportsMonitorDelivery('custom-provider')).toBe(true);

    const nonIdle = nonIdleMonitorProviders();
    expect(nonIdle).toContain('devin');
    for (const idleProvider of [
      'antigravity',
      'cursor',
      'gemini',
      'grok',
      'claude-code',
      'codex',
    ]) {
      expect(nonIdle).not.toContain(idleProvider);
    }
  });

  it('renders guidance from the configured commands', () => {
    const guidance = renderHarnessMonitorInstructions();
    expect(guidance).toContain(HARNESS_CONFIGS.cursor.monitor.command);
    expect(guidance).toContain(HARNESS_CONFIGS.gemini.monitor.command);
    expect(guidance).toContain(HARNESS_CONFIGS.grok.monitor.command);
    expect(guidance).toContain(HARNESS_CONFIGS.antigravity.monitor.command);
  });

  it('keeps an idle Antigravity session reachable with a one-shot background monitor', () => {
    expect(HARNESS_CONFIGS.antigravity.monitorCapability.reach).toEqual(['busy', 'idle']);
    expect(HARNESS_CONFIGS.antigravity.monitor).toMatchObject({
      lifecycle: 'one-shot',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    });
    expect(HARNESS_CONFIGS.antigravity.monitor.command).toMatch(/--provider antigravity --once$/u);
  });
});
