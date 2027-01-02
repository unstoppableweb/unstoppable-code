import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ChatAutomationAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { runsAsAuthor } from '@canopy/core-runtime/node/automation/workflow-schedule-facts';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import type {
  AutomationAction,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineAgentAuthor,
} from '@canopy/execution-engine/types/pipeline';
import type {
  PipelineLocalMetadata,
  PipelineNativeGrant,
  PipelineNativeGrantAuthority,
} from '../pipelines/pipeline-local-metadata-store';

function sortedBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  return [...values].sort((left, right) => {
    const a = key(left);
    const b = key(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function chosenSelections(
  selections: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  if (selections === undefined) return undefined;
  const {
    collectionIds,
    skillRefs,
    pluginRefs,
    mcpServerRefs,
    mcpHttpAuthPreferences,
    unresolvedCapabilities,
    ...normalized
  } = normalizePluginSelections(selections);
  const chosen: ChatTabPluginSelections = {
    ...normalized,
    collectionIds: sortedBy(collectionIds, (id) => id),
    skillRefs: sortedBy(skillRefs, stableStringify),
    pluginRefs: sortedBy(pluginRefs, stableStringify),
    ...((mcpServerRefs?.length ?? 0) > 0
      ? { mcpServerRefs: sortedBy(mcpServerRefs ?? [], stableStringify) }
      : {}),
    ...((mcpHttpAuthPreferences?.length ?? 0) > 0
      ? {
          mcpHttpAuthPreferences: sortedBy(
            mcpHttpAuthPreferences ?? [],
            stableStringify,
          ),
        }
      : {}),
    ...(unresolvedCapabilities !== undefined
      ? {
          unresolvedCapabilities: sortedBy(
            unresolvedCapabilities,
            stableStringify,
          ),
        }
      : {}),
  };
  return chosen.collectionIds.length > 0 ||
    chosen.skillRefs.length > 0 ||
    chosen.pluginRefs.length > 0 ||
    (chosen.mcpServerRefs?.length ?? 0) > 0
    ? chosen
    : undefined;
}

export function grantsAuthority(
  authority:
    | Pick<
        PipelineNativeGrantAuthority,
        'plugins' | 'model' | 'pluginSelections'
      >
    | undefined,
): boolean {
  return (
    (authority?.plugins?.length ?? 0) > 0 ||
    authority?.model !== undefined ||
    chosenSelections(authority?.pluginSelections) !== undefined
  );
}

export function nativeGrantAuthority(
  action: AutomationAction,
): PipelineNativeGrantAuthority | undefined {
  if (
    action.type !== 'worktree_prompt' &&
    action.type !== 'standalone_prompt' &&
    action.type !== 'app_advisor_prompt'
  )
    return undefined;
  const authority: PipelineNativeGrantAuthority = {
    ...(action.approvalMode !== undefined
      ? { approvalMode: action.approvalMode }
      : {}),
    ...((action.plugins?.length ?? 0) > 0 ? { plugins: action.plugins } : {}),
    ...(action.type === 'app_advisor_prompt' && action.model !== undefined
      ? { model: action.model }
      : {}),
    ...withSelections(action.pluginSelections),
  };
  return grantsAuthority(authority) ? authority : undefined;
}

function withSelections(
  selections: ChatTabPluginSelections | undefined,
): Pick<PipelineNativeGrantAuthority, 'pluginSelections'> {
  const chosen = chosenSelections(selections);
  return chosen === undefined ? {} : { pluginSelections: chosen };
}

function authorityOf(
  authority: PipelineNativeGrantAuthority | undefined,
): PipelineNativeGrantAuthority {
  if (!grantsAuthority(authority)) return {};
  return {
    ...(authority?.approvalMode !== undefined
      ? { approvalMode: authority.approvalMode }
      : {}),
    ...((authority?.plugins?.length ?? 0) > 0
      ? { plugins: authority?.plugins }
      : {}),
    ...(authority?.model !== undefined ? { model: authority.model } : {}),
    ...withSelections(authority?.pluginSelections),
  };
}

export function sameNativeGrantAuthority(
  left: PipelineNativeGrantAuthority | undefined,
  right: PipelineNativeGrantAuthority | undefined,
): boolean {
  return (
    stableStringify(authorityOf(left)) === stableStringify(authorityOf(right))
  );
}

export function withNativeGrantAuthority(
  action: ChatAutomationAction,
  authority: PipelineNativeGrantAuthority | undefined,
): ChatAutomationAction {
  if (action.type === 'worktree_session_prompt') return action;
  const { plugins: _plugins, pluginSelections: _selections, ...rest } = action;
  void _plugins;
  void _selections;
  const granted = authorityOf(authority);
  const settings = {
    ...(granted.plugins !== undefined ? { plugins: granted.plugins } : {}),
    ...(granted.pluginSelections !== undefined
      ? { pluginSelections: granted.pluginSelections }
      : {}),
  };
  if (rest.type !== 'app_advisor_prompt') return { ...rest, ...settings };
  const { model: _model, ...advisor } = rest;
  void _model;
  return {
    ...advisor,
    ...settings,
    ...(granted.model !== undefined ? { model: granted.model } : {}),
  };
}

export function nativeGrantContentHash(content: unknown): string {
  return `sha256:${createHash('sha256')
    .update(stableStringify(content))
    .digest('hex')}`;
}

export interface OwnedPipelineFacts {
  metadata: PipelineLocalMetadata;
  content: Pipeline;
  writerKnown: boolean;
}

export function ownedPipelineAuthority(
  automationId: string,
  { metadata, content, writerKnown }: OwnedPipelineFacts,
  fromPipeline: AutomationAction,
): PipelineNativeGrantAuthority | undefined {
  const grant = metadata.nativeGrant;
  if (grant !== undefined && grant.automationId === automationId)
    return grant.contentHash === nativeGrantContentHash(content)
      ? authorityOf(grant)
      : undefined;
  if (metadata.agentAuthor !== undefined || !writerKnown) return undefined;
  return nativeGrantAuthority(fromPipeline);
}

interface NativeGrantRunFacts {
  metadata: (
    pipelineId: string,
  ) => PipelineLocalMetadata | Promise<PipelineLocalMetadata | undefined>;
  stored: (
    pipelineId: string,
  ) => { revision?: number; content: Pipeline } | undefined;
  execution: (executionId: string) => Promise<
    | {
        pipelineId: string;
        parentExecutionId?: string;
        snapshot: unknown;
      }
    | undefined
  >;
  normalize: (content: Pipeline) => unknown;
  runRecord: (automationId: string) => Promise<
    | {
        pipelineId: string | undefined;
        agentAuthor?: PipelineAgentAuthor;
      }
    | undefined
  >;
}

async function runFacts(): Promise<NativeGrantRunFacts> {
  const { getDataDir } = await import('../lib/paths');
  const [
    { readUserPipelineMetadata },
    { getStoredPipelineBySource },
    { loadExecutionState },
    { normalizePipeline },
    { getDefaultShellTypeForCurrentProcess },
    { getAutomationsService },
    { scheduledUserPipelineId },
  ] = await Promise.all([
    import('../pipelines/pipeline-local-metadata-store'),
    import('../pipelines/pipeline-service'),
    import('@canopy/execution-engine/node/pipelines/executor/execution-state'),
    import('@canopy/execution-engine/pipelines/normalize-pipeline'),
    import('@canopy/execution-engine/node/pipelines/default-shell'),
    import('./service'),
    import('./workflow-schedules'),
  ]);
  return {
    metadata: readUserPipelineMetadata,
    stored: (pipelineId) => {
      const read = getStoredPipelineBySource('user', pipelineId);
      return read.success && read.data
        ? {
            ...(read.data.info.revision !== undefined
              ? { revision: read.data.info.revision }
              : {}),
            content: read.data.content,
          }
        : undefined;
    },
    execution: async (executionId) => {
      const state = await loadExecutionState(
        executionId,
        join(getDataDir(), 'pipeline-executions'),
      ).catch(() => null);
      return state
        ? {
            pipelineId: state.pipeline_id,
            ...(state.parent_execution_id !== undefined
              ? { parentExecutionId: state.parent_execution_id }
              : {}),
            snapshot: state.pipeline_snapshot,
          }
        : undefined;
    },
    normalize: (content) =>
      normalizePipeline(content, {
        defaultShell: getDefaultShellTypeForCurrentProcess(),
      }),
    runRecord: async (automationId) => {
      const activity =
        await getAutomationsService().findActivityForBackgroundAuthorization(
          automationId,
        );
      return activity
        ? {
            pipelineId: scheduledUserPipelineId(activity),
            ...(activity.agentAuthor
              ? { agentAuthor: activity.agentAuthor }
              : {}),
          }
        : undefined;
    },
  };
}

export async function resolvePipelineNativeGrant(
  caller: Pick<
    PipelineHostActionCaller,
    'executionId' | 'pipelineId' | 'agentOrigin' | 'initiator'
  >,
): Promise<PipelineNativeGrant | undefined> {
  const { initiator, pipelineId, agentOrigin } = caller;
  if (
    agentOrigin === undefined ||
    initiator?.kind !== 'automation' ||
    pipelineId === undefined
  )
    return undefined;
  try {
    const read = await runFacts();
    const metadata = await read.metadata(pipelineId);
    if (!metadata) return undefined;
    const grant = metadata.nativeGrant;
    if (grant === undefined || metadata.agentAuthor === undefined)
      return undefined;
    const record = await read.runRecord(initiator.automationId);
    if (
      record === undefined ||
      record.pipelineId !== pipelineId ||
      !runsAsAuthor(record.agentAuthor, metadata.agentAuthor)
    )
      return undefined;
    const stored = read.stored(pipelineId);
    if (
      stored === undefined ||
      stored.revision !== grant.pipelineRevision ||
      nativeGrantContentHash(stored.content) !== grant.contentHash
    )
      return undefined;
    const execution = await read.execution(caller.executionId);
    if (
      execution === undefined ||
      execution.parentExecutionId !== undefined ||
      execution.pipelineId !== pipelineId ||
      stableStringify(execution.snapshot) !==
        stableStringify(read.normalize(stored.content))
    )
      return undefined;
    return grant;
  } catch {
    return undefined;
  }
}
