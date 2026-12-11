import { afterEach, describe, expect, it, vi } from 'vitest';

import { ancestorChain } from '../src/parent-chain.js';

const { execFileSync } = vi.hoisted(() => ({
  execFileSync: vi.fn<(command: string, args: readonly string[]) => string>(() => ''),
}));
vi.mock('node:child_process', () => ({ execFileSync }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform');

interface WmiRow {
  ProcessId: number;
  ParentProcessId: number | null;
  Name: string;
}

function table(rows: readonly WmiRow[]): string {
  return JSON.stringify(rows);
}

// ppid 100 ← 200 ← 300 ← 400, a hook walking up from a client wrapper chain.
const ROWS: readonly WmiRow[] = [
  { ProcessId: 100, ParentProcessId: 200, Name: 'cmd.exe' },
  { ProcessId: 200, ParentProcessId: 300, Name: 'powershell.exe' },
  { ProcessId: 300, ParentProcessId: 400, Name: 'copilot.exe' },
  { ProcessId: 400, ParentProcessId: 1, Name: 'wininit.exe' },
];

function onWindows(rows: string): void {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  execFileSync.mockReturnValue(rows);
}

afterEach(() => {
  execFileSync.mockReset();
  if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
});

describe('ancestorChain on win32', () => {
  it('walks the table nearest-first, with names, up to the limit', () => {
    onWindows(table(ROWS));

    expect(ancestorChain(4, 100)).toEqual([
      { pid: 100, name: 'cmd.exe' },
      { pid: 200, name: 'powershell.exe' },
      { pid: 300, name: 'copilot.exe' },
      { pid: 400, name: 'wininit.exe' },
    ]);
    expect(ancestorChain(2, 100)).toEqual([
      { pid: 100, name: 'cmd.exe' },
      { pid: 200, name: 'powershell.exe' },
    ]);
  });

  it('bounds the Windows table lookup below the installed hook timeout', () => {
    onWindows(table(ROWS));

    ancestorChain(4, 100);

    expect(execFileSync).toHaveBeenCalledWith(
      'powershell.exe',
      expect.any(Array),
      expect.objectContaining({ timeout: 2000 }),
    );
  });

  it('stops after the ancestor stopAfter names', () => {
    onWindows(table(ROWS));

    expect(ancestorChain(4, 100, (ancestor) => ancestor.name === 'copilot.exe')).toEqual([
      { pid: 100, name: 'cmd.exe' },
      { pid: 200, name: 'powershell.exe' },
      { pid: 300, name: 'copilot.exe' },
    ]);
  });

  it('unwraps the single object ConvertTo-Json emits for a one-row table', () => {
    onWindows(JSON.stringify({ ProcessId: 300, ParentProcessId: null, Name: 'copilot.exe' }));

    expect(ancestorChain(4, 300)).toEqual([{ pid: 300, name: 'copilot.exe' }]);
  });

  it('keeps the name of a row whose ParentProcessId is null, ending the walk there', () => {
    onWindows(
      table([
        { ProcessId: 100, ParentProcessId: 500, Name: 'cmd.exe' },
        { ProcessId: 500, ParentProcessId: null, Name: 'wininit.exe' },
      ]),
    );

    expect(ancestorChain(4, 100)).toEqual([
      { pid: 100, name: 'cmd.exe' },
      { pid: 500, name: 'wininit.exe' },
    ]);
  });

  it('breaks out of a cycle in the table instead of looping forever', () => {
    onWindows(
      table([
        { ProcessId: 100, ParentProcessId: 200, Name: 'a.exe' },
        { ProcessId: 200, ParentProcessId: 100, Name: 'b.exe' },
      ]),
    );

    expect(ancestorChain(8, 100)).toEqual([
      { pid: 100, name: 'a.exe' },
      { pid: 200, name: 'b.exe' },
    ]);
  });

  it('falls back to a nameless parent entry when the table output is empty', () => {
    onWindows('');

    expect(ancestorChain(4, 100)).toEqual([{ pid: 100, name: '' }]);
  });

  it('falls back to a nameless parent entry when powershell cannot run at all', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    execFileSync.mockImplementation(() => {
      throw new Error('powershell.exe not found');
    });

    expect(ancestorChain(4, 100)).toEqual([{ pid: 100, name: '' }]);
  });

  it('records an empty name for a pid the table does not know, then stops', () => {
    onWindows(table(ROWS));

    expect(ancestorChain(4, 999)).toEqual([{ pid: 999, name: '' }]);
  });
});
