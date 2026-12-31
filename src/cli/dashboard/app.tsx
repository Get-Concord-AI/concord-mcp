import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Box, Text, useApp, useInput, useWindowSize } from 'ink';

import type { AvailableUpdate } from '../../update-notifier.js';
import type { PresenceEntry } from '../../domain/presence.js';
import type { DashboardSnapshot, DashboardTask } from './model.js';

type Pane = 'agents' | 'tasks' | 'alerts' | 'context' | 'timeline';
type Layout = 'wide' | 'stacked' | 'compact';

export interface DashboardAppProps {
  initialSnapshot: DashboardSnapshot;
  loadSnapshot: () => DashboardSnapshot;
  refreshMs?: number;
  width?: number;
  height?: number;
  availableUpdate?: AvailableUpdate;
  loadAvailableUpdate?: () => AvailableUpdate | undefined;
}

interface PanelProps {
  title: string;
  focused: boolean;
  children: ReactNode;
  height?: number | string;
  /** Share of the leftover height, for panes laid out beside a fixed-height pane. */
  grow?: number;
}

/** Rows a panel spends on its border (2) and title (1). */
const PANEL_CHROME_ROWS = 3;

function Panel({ title, focused, children, height, grow }: PanelProps): ReactNode {
  return (
    <Box
      borderStyle="round"
      borderColor={focused ? 'cyan' : 'gray'}
      flexDirection="column"
      height={height}
      flexGrow={grow ?? 0}
      flexBasis={grow === undefined ? undefined : 0}
      overflow="hidden"
      paddingX={1}
    >
      <Box flexShrink={0}>
        <Text bold color={focused ? 'cyan' : 'gray'} wrap="truncate-end">
          {title}
        </Text>
      </Box>
      {children}
    </Box>
  );
}

/** 18% of the body, but never under 5 rows (two agent lines), and never more than half. */
function stackedAgentsHeight(bodyHeight: number): number {
  const minimum = PANEL_CHROME_ROWS + 2;
  return Math.max(
    1,
    Math.min(Math.max(minimum, Math.round(bodyHeight * 0.18)), Math.floor(bodyHeight / 2)),
  );
}

function layoutFor(columns: number): Layout {
  if (columns >= 100) {
    return 'wide';
  }
  if (columns >= 70) {
    return 'stacked';
  }
  return 'compact';
}

function panesFor(layout: Layout): Pane[] {
  return layout === 'compact'
    ? ['tasks', 'alerts', 'timeline']
    : ['agents', 'tasks', 'alerts', 'context', 'timeline'];
}

function ageLabel(seconds: number): string {
  if (seconds < 60) {
    return `${String(seconds)}s`;
  }
  return `${String(Math.floor(seconds / 60))}m`;
}

function livenessMarker(entry: PresenceEntry): ReactNode {
  if (entry.liveness === 'live') {
    return <Text color="green">●</Text>;
  }
  if (entry.liveness === 'idle') {
    return <Text color="yellow">◐</Text>;
  }
  return <Text color="red">○</Text>;
}

function signalAges(agent: PresenceEntry, compact: boolean): string {
  const parts = [`${compact ? 'hb' : 'heartbeat'} ${ageLabel(agent.heartbeatAgeSeconds)}`];
  if (agent.activityAgeSeconds !== null) {
    parts.push(`${compact ? 'act' : 'activity'} ${ageLabel(agent.activityAgeSeconds)}`);
  }
  return parts.join(' · ');
}

function detailedRows(agent: PresenceEntry): number {
  return agent.summary === null ? 2 : 3;
}

/** One line per agent, for panes too short for the detailed layout. */
function CompactAgent({ agent }: { agent: PresenceEntry }): ReactNode {
  const summaryAge =
    agent.summaryAgeSeconds === null ? '' : ` · summary ${ageLabel(agent.summaryAgeSeconds)} old`;
  return (
    <Text wrap="truncate-end">
      {livenessMarker(agent)} {agent.agentId} · {agent.status} · {signalAges(agent, true)}
      {agent.summary === null ? '' : `${summaryAge} · ${agent.summary}`}
    </Text>
  );
}

/** Each agent takes three rows when `rows` allows it, otherwise one; agents that still do not
 * fit are counted on a final "+N more" line so the pane never silently drops them. */
function Agents({ snapshot, rows }: { snapshot: DashboardSnapshot; rows: number }): ReactNode {
  const presence = snapshot.status.presence;
  if (presence.length === 0) {
    return <Text dimColor>No registered agents</Text>;
  }
  const detailed = presence.reduce((total, agent) => total + detailedRows(agent), 0) <= rows;
  if (!detailed) {
    const shown = presence.length <= rows ? presence : presence.slice(0, Math.max(0, rows - 1));
    const hidden = presence.length - shown.length;
    return (
      <>
        {shown.map((agent) => (
          <Box key={agent.agentId} flexShrink={0}>
            <CompactAgent agent={agent} />
          </Box>
        ))}
        {hidden === 0 ? null : (
          <Text dimColor>+{hidden} more · widen or heighten the terminal</Text>
        )}
      </>
    );
  }
  return presence.map((agent) => (
    <Box key={agent.agentId} flexDirection="column" flexShrink={0}>
      <Text wrap="truncate-end">
        {livenessMarker(agent)} {agent.agentId} · {agent.status}
      </Text>
      <Text wrap="truncate-end">{signalAges(agent, false)}</Text>
      {agent.summary === null ? null : (
        <Text wrap="truncate-end">
          {agent.summaryAgeSeconds === null
            ? ''
            : `summary ${ageLabel(agent.summaryAgeSeconds)} old · `}
          {agent.summary}
        </Text>
      )}
    </Box>
  ));
}

function taskMatches(item: DashboardTask, filter: string): boolean {
  if (filter === '') {
    return true;
  }
  const haystack = [
    item.task.taskId,
    item.task.title,
    item.task.agent ?? '',
    item.task.owner ?? '',
    item.touches,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(filter.toLowerCase());
}

/** Scrolls so the selected task stays within the first `rows`; the pane clips the rest. `rows`
 * may underestimate the pane, never overestimate it, or the selection would be clipped. */
function Tasks({
  tasks,
  selectedIndex,
  rows,
}: {
  tasks: DashboardTask[];
  selectedIndex: number;
  rows: number;
}): ReactNode {
  if (tasks.length === 0) {
    return <Text dimColor>No matching tasks</Text>;
  }
  const first = Math.max(0, selectedIndex - Math.max(1, rows) + 1);
  return tasks.slice(first).map((item, offset) => {
    const selected = first + offset === selectedIndex;
    return (
      <Box key={item.task.taskId} flexShrink={0}>
        <Text color={selected ? 'cyan' : 'white'} wrap="truncate-end">
          {selected ? '›' : ' '} {item.task.taskId} · {item.task.status} ·{' '}
          {item.task.agentId ?? item.task.assignedAgentId ?? item.task.agent ?? 'unassigned'} · v
          {item.task.version} · {item.task.title.replace(/\s+/g, ' ')}
        </Text>
      </Box>
    );
  });
}

function alertLines(snapshot: DashboardSnapshot): ReactNode[] {
  const lines: ReactNode[] = [];
  for (const overlap of snapshot.status.overlaps) {
    lines.push(
      <Text key={`overlap-${overlap.a}-${overlap.b}`} color="yellow" wrap="truncate-end">
        ! {overlap.a} ↔ {overlap.b}: {overlap.reasons.join('; ')}
      </Text>,
    );
  }
  for (const claim of snapshot.status.staleClaims) {
    lines.push(
      <Text key={`stale-${claim.taskId}`} color="red" wrap="truncate-end">
        ! {claim.taskId}: stale claim by {claim.agentId ?? 'no one'} ({claim.reason})
      </Text>,
    );
  }
  for (const question of snapshot.status.openQuestions) {
    lines.push(
      <Text
        key={`question-${question.taskId}-${question.question}`}
        color="magenta"
        wrap="truncate-end"
      >
        ? {question.taskId}: {question.question}
      </Text>,
    );
  }
  for (const event of snapshot.events.filter((item) => item.status === 'error')) {
    lines.push(
      <Text key={`event-${String(event.id)}`} color="red" wrap="truncate-end">
        × {event.taskId ?? 'workspace'}: {event.tool} failed
      </Text>,
    );
  }
  return lines;
}

function Alerts({ snapshot }: { snapshot: DashboardSnapshot }): ReactNode {
  const lines = alertLines(snapshot);
  return lines.length === 0 ? <Text dimColor>No coordination alerts</Text> : lines;
}

function Context({ item }: { item: DashboardTask | undefined }): ReactNode {
  if (item === undefined) {
    return <Text dimColor>Select a task to inspect its shared memory</Text>;
  }
  return (
    <>
      <Text bold>
        {item.task.taskId} — {item.task.title}
      </Text>
      <Text wrap="truncate-end">
        owner {item.task.owner ?? '-'} · agent{' '}
        {item.task.agentId ?? item.task.assignedAgentId ?? '-'} · branch {item.task.branch ?? '-'} ·
        activity {item.task.updatedAt} · touches {item.touches}
      </Text>
      {item.updates.slice(-5).map((update) => (
        <Text key={`update-${String(update.id)}`} wrap="truncate-end">
          <Text color={update.kind === 'decision' ? 'green' : 'blue'}>{update.kind}</Text>{' '}
          {update.content}
        </Text>
      ))}
      {item.latestHandoff === undefined ? null : (
        <Text wrap="truncate-end">
          <Text color="yellow">handoff</Text> {item.latestHandoff.whatChanged}
        </Text>
      )}
      {item.latestReview === undefined ? null : (
        <Text wrap="truncate-end">
          <Text color="magenta">review</Text> {item.latestReview.planSummary}
        </Text>
      )}
    </>
  );
}

function shortTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '--:--'
    : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

function Timeline({
  snapshot,
  filter,
}: {
  snapshot: DashboardSnapshot;
  filter: string;
}): ReactNode {
  const events = snapshot.events
    .filter((event) => {
      if (filter === '') {
        return true;
      }
      return [event.taskId ?? '', event.tool, event.detail ?? '']
        .join(' ')
        .toLowerCase()
        .includes(filter.toLowerCase());
    })
    .slice(0, 8);
  if (events.length === 0) {
    return <Text dimColor>No matching activity</Text>;
  }
  return events.map((event) => (
    <Text key={event.id} color={event.status === 'error' ? 'red' : 'white'} wrap="truncate-end">
      {shortTime(event.createdAt)} · {event.taskId ?? 'workspace'} · {event.tool}
      {event.detail === null ? '' : ` · ${event.detail}`}
    </Text>
  ));
}

function Help(): ReactNode {
  return (
    <Panel title="Keyboard help" focused>
      <Text>Tab/Shift-Tab pane · ↑↓ or j/k select task · / filter · r refresh</Text>
      <Text>? close help · q or Ctrl-C quit · Esc clear filter</Text>
    </Panel>
  );
}

function DashboardBody({
  snapshot,
  layout,
  pane,
  tasks,
  selectedIndex,
  filter,
  height,
}: {
  snapshot: DashboardSnapshot;
  layout: Layout;
  pane: Pane;
  tasks: DashboardTask[];
  selectedIndex: number;
  filter: string;
  height: number;
}): ReactNode {
  const selected = tasks[selectedIndex];
  if (layout === 'compact') {
    return (
      <Box flexDirection="column" height={height} overflow="hidden">
        <Panel title="Tasks" focused={pane === 'tasks'} height="35%">
          <Tasks
            tasks={tasks}
            selectedIndex={selectedIndex}
            rows={Math.floor(height * 0.35) - PANEL_CHROME_ROWS}
          />
        </Panel>
        <Panel title="Alerts" focused={pane === 'alerts'} height="25%">
          <Alerts snapshot={snapshot} />
        </Panel>
        <Panel title="Timeline" focused={pane === 'timeline'} height="40%">
          <Timeline snapshot={snapshot} filter={filter} />
        </Panel>
      </Box>
    );
  }

  const overview = (
    <Box flexDirection="column" height="100%" overflow="hidden">
      <Panel title="Agents" focused={pane === 'agents'} height="65%">
        <Agents
          snapshot={snapshot}
          rows={Math.round(Math.round(height * 0.68) * 0.65) - PANEL_CHROME_ROWS}
        />
      </Panel>
      <Panel title="Alerts" focused={pane === 'alerts'} height="35%">
        <Alerts snapshot={snapshot} />
      </Panel>
    </Box>
  );
  const work = (
    <Box flexDirection="column" height="100%" overflow="hidden">
      <Panel title="Tasks" focused={pane === 'tasks'} height="40%">
        <Tasks
          tasks={tasks}
          selectedIndex={selectedIndex}
          rows={Math.floor(height * 0.68 * 0.4) - PANEL_CHROME_ROWS}
        />
      </Panel>
      <Panel title="Task context" focused={pane === 'context'} height="60%">
        <Context item={selected} />
      </Panel>
    </Box>
  );

  if (layout === 'stacked') {
    const agentsHeight = stackedAgentsHeight(height);
    return (
      <Box flexDirection="column" height={height} overflow="hidden">
        <Panel title="Agents" focused={pane === 'agents'} height={agentsHeight}>
          <Agents snapshot={snapshot} rows={agentsHeight - PANEL_CHROME_ROWS} />
        </Panel>
        <Panel title="Tasks" focused={pane === 'tasks'} grow={20}>
          <Tasks
            tasks={tasks}
            selectedIndex={selectedIndex}
            // This pane's 20 of the 82 shares below the agents pane.
            rows={Math.floor(((height - agentsHeight) * 20) / 82) - PANEL_CHROME_ROWS}
          />
        </Panel>
        <Panel title="Alerts" focused={pane === 'alerts'} grow={18}>
          <Alerts snapshot={snapshot} />
        </Panel>
        <Panel title="Task context" focused={pane === 'context'} grow={24}>
          <Context item={selected} />
        </Panel>
        <Panel title="Timeline" focused={pane === 'timeline'} grow={20}>
          <Timeline snapshot={snapshot} filter={filter} />
        </Panel>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" height={height} overflow="hidden">
      <Box flexDirection="row" height="68%" overflow="hidden">
        <Box flexDirection="column" width="35%" overflow="hidden">
          {overview}
        </Box>
        <Box flexDirection="column" width="65%" overflow="hidden">
          {work}
        </Box>
      </Box>
      <Panel title="Timeline" focused={pane === 'timeline'} height="32%">
        <Timeline snapshot={snapshot} filter={filter} />
      </Panel>
    </Box>
  );
}

export function DashboardApp({
  initialSnapshot,
  loadSnapshot,
  refreshMs = 1_000,
  width,
  height,
  availableUpdate: initialAvailableUpdate,
  loadAvailableUpdate,
}: DashboardAppProps): ReactNode {
  const { exit } = useApp();
  const windowSize = useWindowSize();
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [paneIndex, setPaneIndex] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [filter, setFilter] = useState('');
  const [searching, setSearching] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [availableUpdate, setAvailableUpdate] = useState(initialAvailableUpdate);

  const layout = layoutFor(width ?? windowSize.columns);
  const viewportHeight = height ?? Math.max(8, windowSize.rows);
  const chromeHeight = availableUpdate === undefined ? 2 : 3;
  const panes = panesFor(layout);
  const pane = panes[paneIndex % panes.length] ?? 'tasks';
  const tasks = useMemo(
    () => snapshot.tasks.filter((task) => taskMatches(task, filter)),
    [filter, snapshot.tasks],
  );

  const refresh = useCallback(() => {
    try {
      setSnapshot(loadSnapshot());
      if (loadAvailableUpdate !== undefined) {
        setAvailableUpdate(loadAvailableUpdate());
      }
      setError(undefined);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [loadAvailableUpdate, loadSnapshot]);

  useEffect(() => {
    const timer = setInterval(refresh, refreshMs);
    return () => {
      clearInterval(timer);
    };
  }, [refresh, refreshMs]);

  useEffect(() => {
    setSelectedIndex((current) => Math.min(current, Math.max(0, tasks.length - 1)));
  }, [tasks.length]);

  useInput((input, key) => {
    if (showHelp) {
      if (input === '?' || input === 'q' || key.escape) {
        setShowHelp(false);
      }
      return;
    }
    if (searching) {
      if (key.escape || key.return) {
        setSearching(false);
      } else if (key.backspace || key.delete) {
        setFilter((current) => current.slice(0, -1));
      } else if (!key.ctrl && !key.meta && input !== '') {
        setFilter((current) => current + input);
      }
      return;
    }
    if (input === 'q' || (key.ctrl && input === 'c')) {
      exit();
    } else if (input === '?') {
      setShowHelp(true);
    } else if (input === '/') {
      setSearching(true);
    } else if (key.escape) {
      setFilter('');
    } else if (input === 'r') {
      refresh();
    } else if (key.tab) {
      setPaneIndex((current) => {
        const direction = key.shift ? -1 : 1;
        return (current + direction + panes.length) % panes.length;
      });
    } else if (key.downArrow || input === 'j') {
      setSelectedIndex((current) => Math.min(current + 1, Math.max(0, tasks.length - 1)));
    } else if (key.upArrow || input === 'k') {
      setSelectedIndex((current) => Math.max(0, current - 1));
    }
  });

  return (
    <Box flexDirection="column" height={viewportHeight} overflow="hidden">
      <Box justifyContent="space-between" height={1}>
        <Text bold color="cyan">
          Concord · {snapshot.repoName} · LIVE
        </Text>
        <Text dimColor>updated {shortTime(snapshot.generatedAt)}</Text>
      </Box>
      {availableUpdate === undefined ? null : (
        <Box height={1} overflow="hidden">
          <Text bold color="yellow" wrap="truncate-end">
            ↑ Update available {availableUpdate.currentVersion} → {availableUpdate.latestVersion} ·{' '}
            {availableUpdate.command} · restart your MCP client after upgrading
          </Text>
        </Box>
      )}
      {showHelp ? (
        <Box height={Math.max(1, viewportHeight - chromeHeight)} overflow="hidden">
          <Help />
        </Box>
      ) : (
        <DashboardBody
          snapshot={snapshot}
          layout={layout}
          pane={pane}
          tasks={tasks}
          selectedIndex={selectedIndex}
          filter={filter}
          height={Math.max(1, viewportHeight - chromeHeight)}
        />
      )}
      <Box height={1} overflow="hidden">
        {error === undefined ? (
          <Text color={searching ? 'cyan' : 'gray'}>
            {searching
              ? `Filter: ${filter}▌`
              : filter === ''
                ? layout === 'compact'
                  ? 'q quit · / filter · ? help · widen for agent context'
                  : 'q quit · Tab pane · / filter · ? help'
                : `Filter: ${filter} · Esc clear`}
          </Text>
        ) : (
          <Text color="red">Refresh failed: {error}</Text>
        )}
      </Box>
    </Box>
  );
}
