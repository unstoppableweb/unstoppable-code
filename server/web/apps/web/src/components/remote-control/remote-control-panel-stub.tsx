'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { Stack } from '@canopy/ui-shared/components';
import type { ReactNode } from 'react';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type { RemoteControlSessionShellState } from './remote-control-types';
import {
  RemoteControlCommandButton,
  RemoteControlPanelShell,
} from './remote-control-panel-shell';
import { useBrandOptional } from '@/components/brand-provider';
import { Surface } from '@canopy/ui-shared/components';

/**
 * Result of dispatching a portal command (frontend plan §3, §9).
 *
 * - `commandId` identifies the queued command on the server.
 * - `queuedWhileReconnecting` is set when the command was accepted but
 *   parked behind the local Canopy reconnect; the panel surfaces a
 *   "queued" notice instead of the normal feedback.
 * - `chatId` is populated by the chat adapter when the command created a
 *   new chat; the chat panel uses it to update its selected chat id so
 *   subsequent sends carry the same id without waiting for the
 *   `chat_summary` projection delta.
 */
export interface RemoteControlCommandResult {
  /** Present for small-RPC commands the server resolves synchronously. */
  result?: Record<string, unknown>;
  commandId: string;
  queuedWhileReconnecting: boolean;
  chatId?: string;
  ok?: boolean;
  /** Present when a waited command reached a terminal failed/expired state. */
  error?: string;
  /** Coded handled failures (for example a sleeping cloud sandbox). */
  errorCode?: string;
  errorDetails?: unknown;
  fileDirectoryDiscarded?: boolean;
}

export interface RemoteControlPanelProps {
  sessionId?: string;
  target?: RemoteControlSidebarTarget;
  state: RemoteControlSessionShellState;
  commandsDisabled?: boolean;
  visibleStatus?: RemoteControlConnectionStatus;
  /**
   * True while the panel has no usable cached data yet — either the
   * page is still hydrating its first `/state` snapshot, or the user
   * just switched to a scope whose `portal.state.request` has not
   * surfaced events back. Panels swap their "No X synced" empty copy
   * for a "Syncing..." hint while this is true so the user knows
   * something is in flight rather than that nothing exists.
   */
  hydrating?: boolean;
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  standaloneChatId?: string;
  onSendCommand?: (request: {
    type: string;
    target?: Record<string, string | undefined>;
    payload: unknown;
  }) => Promise<RemoteControlCommandResult>;
}

interface RemoteControlPanelStubProps extends RemoteControlPanelProps {
  title: string;
  /** Optional summary of cached entities relevant to this panel. */
  summary?: string;
  /**
   * Optional command kind used by the "Request fresh data" button. Defaults
   * to a generic state refresh which is always supported by local Canopy.
   */
  refreshCommandType?: string;
}

/**
 * Minimal panel renderer used while the rich UI is bootstrapped. Every
 * panel:
 *
 * - reads from the cached `RemoteControlSessionShellState` (per plan §F2.8);
 * - exposes a "Request fresh data" command which is disabled when the
 *   connection-status hook reports disconnected (per plan §F2.8);
 * - surfaces the queued / failed notice via {@link RemoteControlCommandButton}.
 *
 * Each per-feature panel wraps this with a feature-specific title and an
 * optional `refreshCommandType` so the right command is posted (e.g.
 * `portal.script.logs.request` for the scripts panel). Richer interactions
 * land incrementally as feature proxying expands; the panel surface here
 * intentionally stays small so the shell composes deterministically while
 * the protocol matures.
 */
export function RemoteControlPanelStub({
  title,
  state,
  summary,
  visibleStatus = 'inactive',
  commandsDisabled = true,
  onSendCommand,
  target,
  refreshCommandType = 'portal.state.request',
}: RemoteControlPanelStubProps) {
  const brand = useBrandOptional();
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  const handleRefresh = async (): Promise<void> => {
    if (!onSendCommand) return;
    await onSendCommand({
      type: refreshCommandType,
      target: targetToCommandTarget(target),
      payload: {},
    });
  };
  const description =
    summary ??
    (state.chatMessages.length > 0
      ? 'Cached portal data is available.'
      : `Waiting for ${brandDisplayName} to send portal data.`);
  const slug = title.toLowerCase().replace(/\s+/g, '-');
  return (
    <RemoteControlPanelShell
      title={title}
      description={description}
      visibleStatus={visibleStatus}
      commandsDisabled={commandsDisabled}
      testId={`remote-control-panel-${slug}`}
      actions={
        onSendCommand ? (
          <RemoteControlCommandButton
            label="Refresh"
            onClick={handleRefresh}
            commandsDisabled={commandsDisabled}
            visibleStatus={visibleStatus}
            variant="secondary"
            testId={`remote-control-panel-${slug}-refresh`}
          />
        ) : undefined
      }
    >
      <RemoteControlPanelStubBody title={title} state={state} target={target} />
    </RemoteControlPanelShell>
  );
}

function StubEmptyHint({
  title,
  description,
}: {
  title: string;
  description: string;
}): ReactNode {
  return (
    <Surface variant="base" corner="16" className="mx-auto max-w-md">
      <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
        <p className="text-s font-semibold fg-primary">{title}</p>
        <p className="text-xs fg-secondary">{description}</p>
      </div>
    </Surface>
  );
}

function RemoteControlPanelStubBody({
  title,
  state,
  target,
}: {
  title: string;
  state: RemoteControlSessionShellState;
  target?: RemoteControlSidebarTarget;
}) {
  const brand = useBrandOptional();
  const brandDisplayName = brand?.displayName ?? 'the desktop app';
  switch (title) {
    case 'Activity':
      return (
        <ul className="flex flex-col gap-1 text-xs fg-secondary">
          <li>
            Workspaces:{' '}
            <strong className="fg-primary">{state.workspaces.length}</strong>
          </li>
          <li>
            Worktrees:{' '}
            <strong className="fg-primary">{state.worktrees.length}</strong>
          </li>
          <li>
            Standalone chats:{' '}
            <strong className="fg-primary">
              {state.standaloneChats.length}
            </strong>
          </li>
          <li>
            Running scripts:{' '}
            <strong className="fg-primary">
              {state.scriptRuns.filter((s) => s.status === 'running').length}
            </strong>
          </li>
          <li>
            Running pipelines:{' '}
            <strong className="fg-primary">
              {state.pipelineRuns.filter((p) => p.status === 'running').length}
            </strong>
          </li>
        </ul>
      );
    case 'Terminal': {
      const buffer = pickTerminalBuffer(state, target);
      return buffer ? (
        <Surface variant="subtle" corner="8">
          <CodeBlock
            variant="command-preview"
            size="2xs"
            wrap="words"
            tone="secondary"
            replay="inherit"
            overflow="visible"
          >
            {buffer}
          </CodeBlock>
        </Surface>
      ) : (
        <StubEmptyHint
          title="No terminal output"
          description="No terminal output cached for this target."
        />
      );
    }
    case 'Scripts':
      return state.scriptRuns.length === 0 ? (
        <StubEmptyHint
          title="No script runs"
          description="No script runs cached."
        />
      ) : (
        <ul className="flex flex-col gap-1 text-xs fg-secondary">
          {state.scriptRuns.map((run) => (
            <li key={run.localId}>
              <span className="fg-primary">{run.name}</span> —{' '}
              <em>{run.status}</em>
            </li>
          ))}
        </ul>
      );
    case 'Hooks':
      return state.hookRuns.length === 0 ? (
        <StubEmptyHint
          title="No hook runs"
          description="No hook runs cached."
        />
      ) : (
        <ul className="flex flex-col gap-1 text-xs fg-secondary">
          {state.hookRuns.map((run) => (
            <li key={run.localId}>
              <span className="fg-primary">{run.name}</span> —{' '}
              <em>{run.status}</em>
            </li>
          ))}
        </ul>
      );
    case 'Plans':
      return state.plans.length === 0 ? (
        <StubEmptyHint title="No plans" description="No plans cached." />
      ) : (
        <ul className="flex flex-col gap-1 text-xs fg-secondary">
          {state.plans.map((plan) => (
            <li key={plan.localId}>
              <span className="fg-primary">{plan.title}</span> —{' '}
              <em>{plan.status}</em>
            </li>
          ))}
        </ul>
      );
    case 'Pipelines':
      return state.pipelineRuns.length === 0 ? (
        <StubEmptyHint
          title="No workflow runs"
          description="No workflow runs cached."
        />
      ) : (
        <ul className="flex flex-col gap-1 text-xs fg-secondary">
          {state.pipelineRuns.map((run) => (
            <li key={run.localId}>
              <span className="fg-primary">{run.pipelineName}</span> —{' '}
              <em>{run.status}</em>
            </li>
          ))}
        </ul>
      );
    case 'Diff': {
      const entries = Object.entries(state.diffSnapshots);
      return entries.length === 0 ? (
        <StubEmptyHint
          title="No diffs"
          description="No diff snapshots cached."
        />
      ) : (
        <ul className="flex flex-col gap-2 text-xs">
          {entries.map(([filePath, snapshot]) => (
            <li key={filePath}>
              <p className="font-medium fg-primary">{filePath}</p>
              {snapshot.rangeLabel && (
                <p className="text-3xs fg-secondary">{snapshot.rangeLabel}</p>
              )}
            </li>
          ))}
        </ul>
      );
    }
    case 'Files': {
      const dirs = Object.keys(state.fileTree);
      return dirs.length === 0 ? (
        <StubEmptyHint title="No files" description="No file tree cached." />
      ) : (
        <ul className="flex flex-col gap-2 text-xs fg-secondary">
          {dirs.map((dir) => (
            <li key={dir}>
              <p className="font-medium fg-primary">{dir}</p>
              <ul className="pl-3 list-disc">
                {state.fileTree[dir].map((entry) => (
                  <li key={entry.name}>
                    {entry.name}
                    {entry.isDir ? '/' : ''}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      );
    }
    case 'Worktree Chat':
    case 'Standalone Chat':
      return state.chatMessages.length === 0 ? (
        <StubEmptyHint
          title="No messages"
          description="No messages cached for this target."
        />
      ) : (
        <Stack as="ul" gap="inline">
          {state.chatMessages.map((message) => (
            <Surface
              gap="tight"
              key={`${message.localChatId}-${message.localMessageId}`}
              as="li"
              variant="base"
              corner="8"
              padding="tight"
            >
              <p className="text-3xs font-semibold fg-secondary">
                {message.role}
              </p>
              <p className="whitespace-pre-wrap fg-primary">
                {message.content}
              </p>
            </Surface>
          ))}
        </Stack>
      );
    default:
      return state.chatMessages.length > 0 ? (
        <StubEmptyHint
          title="Cached data available"
          description="Cached portal data is available."
        />
      ) : (
        <StubEmptyHint
          title={`Waiting for ${brandDisplayName}`}
          description={`Waiting for ${brandDisplayName} to send portal data.`}
        />
      );
  }
}

function pickTerminalBuffer(
  state: RemoteControlSessionShellState,
  target?: RemoteControlSidebarTarget,
): string | null {
  const ids = Object.keys(state.terminalBuffers);
  if (ids.length === 0) return null;
  if (target?.kind === 'worktree') {
    const match = ids.find((id) => id.includes(target.worktreeLocalId));
    if (match) return state.terminalBuffers[match];
  }
  return state.terminalBuffers[ids[0]];
}

function targetToCommandTarget(
  target: RemoteControlSidebarTarget | undefined,
): Record<string, string | undefined> | undefined {
  if (!target || target.kind === 'empty') return undefined;
  if (target.kind === 'worktree') {
    return {
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
    };
  }
  if (target.kind === 'workspace') {
    return { workspaceLocalId: target.workspaceLocalId };
  }
  return { standaloneChatLocalId: target.standaloneChatId };
}
