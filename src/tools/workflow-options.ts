import type { AdapterNotice } from '../adapter-check.js';
import type { AgentIdentity, OpenCodeRequestIdentityMetadata } from '../domain/identity.js';
import type { TelemetryRecorder } from '../telemetry/events.js';
import type { AvailableUpdate } from '../update-notifier.js';
import type { WorkspaceContext } from '../workspaces/manager.js';
import type { AgentMessageDispatcher } from './agent-messages.js';
import type { SelectWorkspace } from './workspace-routing.js';

export interface WorkflowToolsOptions {
  /** Runs after each write, given the workspace a call pinned across an await. */
  onWrite?: ((workspace?: WorkspaceContext) => void) | undefined;
  selectWorkspace?: SelectWorkspace | undefined;
  session?: AgentIdentity | undefined;
  getAvailableUpdate?: (() => AvailableUpdate | undefined) | undefined;
  dispatcher?: AgentMessageDispatcher | undefined;
  telemetry?: TelemetryRecorder | undefined;
  getAdapterNotice?: (() => AdapterNotice | undefined) | undefined;
  requestIdentity?:
    ((meta: OpenCodeRequestIdentityMetadata | undefined) => AgentIdentity | undefined) | undefined;
  ancestors?: (() => number[]) | undefined;
}
