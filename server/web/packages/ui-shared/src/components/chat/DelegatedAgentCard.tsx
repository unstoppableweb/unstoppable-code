import { Tooltip } from '../../primitives/Tooltip';
import { CodeBlock } from '../../primitives/CodeBlock';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import {
  memo,
  useCallback,
  useEffect,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  AgentDelegationSnapshot,
  AgentDelegationUsage,
  DelegationWorkspaceChanges,
} from '@canopy/protocol/delegation';
import { visibleDelegationPrompt } from '../../lib/delegation-display';
import { AgentBlockCard } from './AgentBlockCard';
import { DelegatedAgentCapabilities } from './DelegatedAgentCapabilities';
import { AgentCardOpenChatAction } from './AgentCardOpenChatAction';
import {
  DELEGATED_AGENT_CHANGES_FAILED_LABEL,
  DELEGATED_AGENT_CHANGES_RETRY_LABEL,
  DELEGATED_AGENT_DIFF_SHORTENED_LABEL,
  DELEGATED_AGENT_LOADING_CHANGES_LABEL,
  DELEGATED_AGENT_NO_CHANGES_LABEL,
  DELEGATED_AGENT_NO_DIFF_LABEL,
  DELEGATED_AGENT_QUEUED_LABEL,
  DELEGATED_AGENT_REFRESH_CHANGES_LABEL,
  DELEGATED_AGENT_SHOW_CHANGES_LABEL,
  DELEGATED_AGENT_STOP_ACCESSIBLE_LABEL,
  DELEGATED_AGENT_STOP_WITH_DESCENDANTS_LABEL,
  delegatedAgentChangesShownLabel,
  delegatedAgentQueueDetail,
  delegatedAgentStatusLabel,
  hasDelegatedAgentCapabilityEntries,
} from './delegated-agent-copy';
import { TaskStopButton } from './TaskStopButton';
import { Button } from '../../primitives/Button';
import { Disclosure } from '../../primitives/Disclosure';
import { StatusLabel } from '../../primitives/StatusLabel';
import { Fact, FactList } from '../../primitives/FactList';

/** Header status while the delegate's request waits in its parent's queue. */
export const DELEGATED_AGENT_WAITING_ON_PARENT_LABEL = 'Waiting for the parent';

const DELEGATION_METADATA_CLASSNAME =
  'flex flex-col gap-2 border-b px-2.5 py-2 text-3xs';

export interface DelegatedAgentCardProps {
  snapshot: AgentDelegationSnapshot;
  parentHarnessId: string;
  description: string;
  prompt: string;
  executionMode: 'foreground' | 'background';
  children?: ReactNode;
  onCopyNativeSessionId?: (id: string) => void;
  /** Opens this managed subagent's chat from its expanded details. */
  onOpenChat?: () => void;
  /** Reports committed expansion changes and a final collapse on unmount. */
  onExpandedChange?: (expanded: boolean) => void;
  /**
   * Stops this delegation and the tasks it started. Resolves `true` once the
   * host accepted the stop, keeping the control in its working state until
   * the row settles; `false` or a rejection re-enables it (the host reports
   * the failure). Hosts that cannot stop a delegation omit it.
   */
  onStop?: () => Promise<boolean>;
  /** Whether tasks this delegation started are still queued or running. */
  hasLiveDescendants?: boolean;
  /**
   * Reads an isolated delegate's changes from its retained worktree. Hosts
   * that cannot read the worktree omit it.
   */
  onLoadChanges?: () => Promise<DelegationWorkspaceChanges>;
  /**
   * The host reports that this delegate's request to its parent is queued
   * and not yet claimed. A live card shows one status line; the request
   * itself is never rendered. Hosts without a delegation queue omit it.
   */
  waitingOnParent?: boolean;
}

type ChangesState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'loaded'; readonly changes: DelegationWorkspaceChanges }
  | { readonly kind: 'failed' };

/** An isolated delegate's changes, read from Git only when asked for. */
function DelegatedAgentChanges({
  load,
}: {
  load: () => Promise<DelegationWorkspaceChanges>;
}): JSX.Element {
  const [state, setState] = useState<ChangesState>({ kind: 'idle' });
  const read = useCallback((): void => {
    setState({ kind: 'loading' });
    load().then(
      (changes) => setState({ kind: 'loaded', changes }),
      () => setState({ kind: 'failed' }),
    );
  }, [load]);
  if (state.kind === 'loading')
    return (
      <p role="status" className="fg-secondary">
        {DELEGATED_AGENT_LOADING_CHANGES_LABEL}
      </p>
    );
  if (state.kind !== 'loaded')
    return (
      <div className="flex flex-col gap-1">
        {state.kind === 'failed' && (
          <p>
            <StatusLabel>{DELEGATED_AGENT_CHANGES_FAILED_LABEL}</StatusLabel>
          </p>
        )}
        <Button
          className="self-start"
          variant="link"
          data-testid="delegated-agent-show-changes"
          onClick={read}
        >
          {state.kind === 'failed'
            ? DELEGATED_AGENT_CHANGES_RETRY_LABEL
            : DELEGATED_AGENT_SHOW_CHANGES_LABEL}
        </Button>
      </div>
    );
  const { files, omittedFiles } = state.changes;
  return (
    <div
      data-testid="delegated-agent-changes"
      className="flex flex-col gap-1 fg-secondary"
    >
      {files.length ? null : <p>{DELEGATED_AGENT_NO_CHANGES_LABEL}</p>}
      {files.map((file) => (
        <Disclosure
          key={file.path}
          label={
            <>
              <span className={REPLAY_BLOCK_CLASS}>{file.path}</span>
              {` · ${file.change}`}
            </>
          }
          dataTestId="delegated-change"
        >
          {file.diff ? (
            <CodeBlock
              variant="bare"
              size="inherit"
              wrap="words"
              tone="inherit"
              replay="block"
              className="max-h-48"
            >
              {file.diff}
            </CodeBlock>
          ) : (
            <p>{DELEGATED_AGENT_NO_DIFF_LABEL}</p>
          )}
          {file.diffTruncated && <p>{DELEGATED_AGENT_DIFF_SHORTENED_LABEL}</p>}
        </Disclosure>
      ))}
      {omittedFiles ? (
        <p>{delegatedAgentChangesShownLabel(files.length)}</p>
      ) : null}
      <Button className="self-start" variant="link" onClick={read}>
        {DELEGATED_AGENT_REFRESH_CHANGES_LABEL}
      </Button>
    </div>
  );
}

export function delegatedAgentRouteMetadata(
  snapshot: AgentDelegationSnapshot,
): {
  selected: string;
  selectedId?: string;
  runtime: string;
  runtimeId?: string;
} {
  const route = snapshot.routeSnapshot;
  // A host with no route snapshot of its own may report the runtime model.
  const reported = route ? undefined : snapshot.reportedRoute;
  // Without a route, a host's label for the requested model names it, with
  // its id beside it as a route's selected model shows.
  const requestedLabel = snapshot.requestedModelLabel;
  const requestedId =
    requestedLabel === undefined ? undefined : snapshot.requestedModelId;
  return {
    selected:
      route?.selectedModelLabel ??
      route?.selectedModelId ??
      requestedLabel ??
      snapshot.requestedModelId ??
      'Preparing model',
    ...(route?.selectedModelId
      ? { selectedId: route.selectedModelId }
      : requestedId
        ? { selectedId: requestedId }
        : {}),
    runtime:
      route?.runtimeModelLabel ??
      route?.runtimeModelId ??
      reported?.runtimeModelLabel ??
      delegatedAgentUnroutedLabel(snapshot),
    ...(route?.runtimeModelId
      ? { runtimeId: route.runtimeModelId }
      : reported?.runtimeModelId
        ? { runtimeId: reported.runtimeModelId }
        : {}),
  };
}

/**
 * What a route field reads before its host reports one: `Preparing` while
 * the delegate hasn't started, `Not reported` once it has, for a host that
 * never reports its route (cloud chats run delegates on Core's route).
 */
export function delegatedAgentUnroutedLabel(
  snapshot: Pick<AgentDelegationSnapshot, 'status'>,
): string {
  return snapshot.status === 'pending' ? 'Preparing' : 'Not reported';
}

/**
 * A delegate's Usage line (CAN-7043): its token counts once reported, then
 * its cost. A cost with no counts yet says so rather than showing zeros.
 * Undefined when nothing is known, so the line is hidden.
 */
export function delegatedAgentUsageText(
  usage: AgentDelegationUsage | undefined,
): string | undefined {
  if (usage === undefined) return undefined;
  const parts: string[] = [];
  if (usage.inputTokens !== undefined)
    parts.push(`${String(usage.inputTokens)} input`);
  if (usage.outputTokens !== undefined)
    parts.push(`${String(usage.outputTokens)} output`);
  if (usage.costUsd !== undefined) {
    if (parts.length === 0) parts.push('Tokens not reported yet');
    parts.push(`$${usage.costUsd.toFixed(4)}`);
  }
  return parts.length === 0 ? undefined : parts.join(' · ');
}

/** Shared desktop and Portal presentation; native actions are explicitly supplied by the host. */
export const DelegatedAgentCard = memo(function DelegatedAgentCard({
  snapshot,
  parentHarnessId,
  description,
  prompt,
  executionMode,
  children,
  onCopyNativeSessionId,
  onOpenChat,
  onExpandedChange,
  onStop,
  hasLiveDescendants = false,
  onLoadChanges,
  waitingOnParent = false,
}: DelegatedAgentCardProps): JSX.Element {
  const route = snapshot.routeSnapshot;
  const live = snapshot.status === 'pending' || snapshot.status === 'running';
  const queued = snapshot.status === 'pending' && snapshot.phase === 'queued';
  const running = !queued && live;
  const [stopSent, setStopSent] = useState(false);
  // A settled row drops the control; a later follow-up run starts fresh.
  useEffect(() => {
    if (!live) setStopSent(false);
  }, [live]);
  const stopping = stopSent || snapshot.stopRequested?.status === 'accepted';
  const handleStop = useCallback((): void => {
    if (!onStop || stopping) return;
    setStopSent(true);
    onStop().then(
      (accepted) => {
        if (!accepted) setStopSent(false);
      },
      () => setStopSent(false),
    );
  }, [onStop, stopping]);
  const statusLabel = delegatedAgentStatusLabel(snapshot);
  const capabilities = snapshot.capabilities;
  const queueDetail = delegatedAgentQueueDetail(snapshot.queue);
  const { selected, selectedId, runtime, runtimeId } =
    delegatedAgentRouteMetadata(snapshot);
  const usageText = delegatedAgentUsageText(snapshot.usage);
  const sameModel = selected === runtime && selectedId === runtimeId;
  // A direct child of this chat gains nothing from "Depth 1 · Parent: This
  // chat"; lineage is shown only for nested delegates.
  const nested =
    snapshot.parentDelegationId !== undefined || (snapshot.depth ?? 1) > 1;
  const sameThinking =
    route?.requestedThinkingLevel !== undefined &&
    route.requestedThinkingLevel === route.effectiveThinkingLevel;
  return (
    <section
      data-testid="chat-delegated-agent"
      data-delegation-id={snapshot.delegationId}
    >
      <AgentBlockCard
        dataTestId="agent-block-shared"
        subagentType={
          // An unreported harness is left out once the delegate has started.
          route?.harnessId === undefined && snapshot.status !== 'pending'
            ? selected
            : `${selected} · ${route?.harnessId ?? 'Preparing'}`
        }
        description={description || 'Delegated task'}
        prompt={visibleDelegationPrompt(prompt)}
        result={snapshot.finalText}
        runInBackground={executionMode === 'background'}
        isRunning={running}
        isError={
          snapshot.status === 'failed' ||
          snapshot.status === 'deadline_exceeded'
        }
        expandLabel="Expand delegated task"
        collapseLabel="Collapse delegated task"
        onExpandedChange={onExpandedChange}
        headerStatus={
          nested ? (
            <Tooltip
              label={
                snapshot.parentDelegationId
                  ? `Parent: ${snapshot.parentDescription ?? snapshot.parentDelegationId}`
                  : 'Parent: This chat'
              }
              clamp
              replayBlock
              disabled={
                !(snapshot.parentDelegationId
                  ? `Parent: ${snapshot.parentDescription ?? snapshot.parentDelegationId}`
                  : 'Parent: This chat')
              }
              className="min-w-0 max-w-full"
              allowShrink
            >
              <span
                data-testid="delegated-agent-lineage"
                // The parent's description is conversation content.
                className={`${REPLAY_BLOCK_CLASS} min-w-0 truncate fg-secondary`}
              >
                {`Depth ${snapshot.depth ?? 1} · Parent: ${snapshot.parentDescription ?? snapshot.parentDelegationId ?? 'This chat'}`}
              </span>
            </Tooltip>
          ) : undefined
        }
        headerTrailing={
          snapshot.approvalPending ? (
            <span role="status" className="ml-auto shrink-0 fg-secondary">
              Awaiting approval
            </span>
          ) : waitingOnParent && live ? (
            <span
              data-testid="delegated-agent-waiting-on-parent"
              role="status"
              className="ml-auto shrink-0 fg-secondary"
            >
              {DELEGATED_AGENT_WAITING_ON_PARENT_LABEL}
            </span>
          ) : queued ? (
            <span
              data-testid="delegated-agent-queue-status"
              role="status"
              className="ml-auto shrink-0 fg-secondary"
            >
              {DELEGATED_AGENT_QUEUED_LABEL}
              {queueDetail ? (
                <span className="fg-tertiary"> · {queueDetail}</span>
              ) : null}
            </span>
          ) : !live && statusLabel ? (
            <span
              data-testid="delegated-agent-status"
              className="ml-auto shrink-0 fg-secondary"
            >
              {statusLabel}
            </span>
          ) : undefined
        }
        headerAction={
          onStop && live ? (
            <TaskStopButton
              stopping={stopping}
              onStop={handleStop}
              accessibleLabel={DELEGATED_AGENT_STOP_ACCESSIBLE_LABEL}
              title={
                hasLiveDescendants
                  ? DELEGATED_AGENT_STOP_WITH_DESCENDANTS_LABEL
                  : DELEGATED_AGENT_STOP_ACCESSIBLE_LABEL
              }
              dataTestId="delegated-agent-stop"
            />
          ) : undefined
        }
        metadata={
          <div
            data-testid="delegated-agent-metadata"
            className={DELEGATION_METADATA_CLASSNAME}
          >
            {onOpenChat ? (
              <AgentCardOpenChatAction onOpenChat={onOpenChat} />
            ) : null}
            <FactList
              size="inherit"
              columnGap="3"
              rowGap="1"
              labelTone="secondary"
              valueTone="secondary"
            >
              <Fact label="Model">
                {selected} {selectedId ? <span>({selectedId})</span> : null}
              </Fact>
              {!sameModel && (
                <Fact label="Runtime model">
                  {runtime} {runtimeId ? <span>({runtimeId})</span> : null}
                </Fact>
              )}
              <Fact label="Harness">
                {parentHarnessId} →{' '}
                {route?.harnessId ??
                  snapshot.reportedRoute?.harnessId ??
                  delegatedAgentUnroutedLabel(snapshot)}
              </Fact>
              <Fact label="Execution">{executionMode}</Fact>
              {snapshot.resultIndex !== undefined && (
                <Fact label="Result">{`Result ${snapshot.resultIndex}`}</Fact>
              )}
              <Fact label="Workspace">
                {snapshot.isolatedWorkspace
                  ? snapshot.workspaceDiscarded
                    ? 'Isolated · discarded'
                    : 'Isolated · retained'
                  : 'Shared with parent'}
              </Fact>
              <Fact label="Permissions">
                {snapshot.permissions?.writePaths.length ? (
                  <>
                    Read/search and edits within:{' '}
                    <span className={REPLAY_BLOCK_CLASS}>
                      {snapshot.permissions.writePaths.join(', ')}
                    </span>
                    . Parent approvals apply.
                  </>
                ) : (
                  'Read and search'
                )}
              </Fact>
              {hasDelegatedAgentCapabilityEntries(capabilities) ? (
                <DelegatedAgentCapabilities summary={capabilities} />
              ) : null}
              {snapshot.control && (
                <Fact label="Command">
                  {snapshot.control.operation.replace('_', ' ')} ·{' '}
                  {snapshot.control.status}
                  {snapshot.control.error ? (
                    <>
                      :{' '}
                      <span className={REPLAY_BLOCK_CLASS}>
                        {snapshot.control.error}
                      </span>
                    </>
                  ) : null}
                </Fact>
              )}
              {!sameThinking && route?.requestedThinkingLevel && (
                <Fact label="Requested thinking">
                  {route?.requestedThinkingLevel}
                </Fact>
              )}
              <Fact label={sameThinking ? 'Thinking' : 'Effective thinking'}>
                {route?.effectiveThinkingLevel ?? 'Not reported'}
              </Fact>
              {usageText !== undefined && (
                <Fact label="Usage">{usageText}</Fact>
              )}
            </FactList>
            {snapshot.isolatedWorkspace &&
              !snapshot.workspaceDiscarded &&
              onLoadChanges && <DelegatedAgentChanges load={onLoadChanges} />}
            {snapshot.nativeSessionId && onCopyNativeSessionId && (
              <Button
                variant="link"
                onClick={() => {
                  if (snapshot.nativeSessionId)
                    onCopyNativeSessionId(snapshot.nativeSessionId);
                }}
              >
                Copy native session ID
              </Button>
            )}
            {snapshot.error && (
              <p>
                <StatusLabel>
                  <span className={REPLAY_BLOCK_CLASS}>
                    {snapshot.error.message}
                  </span>
                </StatusLabel>
              </p>
            )}
          </div>
        }
        subBlocks={children}
      />
    </section>
  );
});
