import {
  legacyChatWatcherToCanonical,
  type CanonicalChatWatcherEntry,
  type ChatWatcherAvailability,
  type ChatWatcherEvidence,
  type ResolvedChatWatcherTarget,
  type TrustedChatWatcherRecipient,
  type UnresolvedLegacyChatWatcher,
} from '@canopy/desktop-shared/lib/chat-watcher-contracts';
import {
  COWORK_HOME_WORKTREE_ID,
  type ProjectOwnerContext,
} from '@canopy/desktop-shared/types';
import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  isBotPrimaryAlias,
  isBotPrimaryScopeTask,
  resolveBotPrimaryAddress,
} from '../bots/primary-chat';
import {
  captureBotEffectAdmission,
  combineBotEffectAdmissions,
  resolveBotEffectTarget,
  runResolvedBotEffect,
  type BotAdmissionCapture,
  type BotEffectAdmission,
} from '../bots/bot-effect-admission';
import { isRetiredPlanChatScope } from '@canopy/desktop-shared/lib/retired-chat-scopes';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import {
  assertWorkspaceTargetRuntimeStartAllowed,
  isWorkspaceTargetRemovalPending,
} from '../lib/workspace-target-exclusion';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import {
  getCallerOwner,
  requireAuthorizedProjectIdentity,
} from '../project-discovery/owner-policy';
import {
  resolveAuthorizedWatcherChat,
  watcherChatIdentity,
  type AuthorizedWatcherChatIdentity,
} from '../project-discovery/chat-target';
import {
  readTaskWatcherChats,
  WatcherChatUnreadableError,
} from '../project-discovery/runtime-state';
import {
  isDiscoverableWorkEntry,
  isDiscoverableWorktree,
  listDiscoverableTaskIds,
} from '../project-discovery/chats-list';
import {
  readCommittedTaskSnapshot,
  readProjectEntries,
  readProjectWorktree,
} from '../project-discovery/sources';
import {
  ensureBotRegistryLoaded,
  requireBot,
  requireBotWorkspace,
} from '../project-discovery/bots/registry';
import {
  isBotTaskEligible,
  readBotEntries,
  requireBotAccess,
} from '../project-discovery/bots/target';
import {
  recordWatcherAccessRead,
  recordWatcherInspectResource,
} from '../observability/work-aggregates';

/** Safe to project: never propagate target-derived errors from policy/storage. */
export class ChatWatcherAccessError extends Error {
  public constructor(public readonly reason: ChatWatcherAvailability) {
    super('Chat watcher access is unavailable.');
    this.name = 'ChatWatcherAccessError';
  }
}

export type ChatWatcherAccessDecision =
  | {
      allowed: true;
      target: ResolvedChatWatcherTarget;
      caller: ProjectDiscoveryCaller;
      accountEpoch: number;
      sourceOwner: ProjectOwnerContext | null;
      resourceIncarnation: string;
      primaryAlias?: { alias: true; primaryRevision: number };
      /** Main-only, authorized scope for TranscriptReader's bound turn query. */
      context?: AuthorizedWatcherChatIdentity;
      botAdmission?: BotEffectAdmission;
    }
  | {
      allowed: false;
      reason: ChatWatcherAvailability;
      /** CAN-10128: the chat state could not be read; not a denial. */
      stateUnreadable?: true;
    };

export type LegacyChatWatcherAccessResolution =
  | {
      ok: true;
      entry: CanonicalChatWatcherEntry;
      target: ResolvedChatWatcherTarget;
    }
  | { ok: false; reason: ChatWatcherAvailability };

const resourceCaller: ProjectDiscoveryCaller = {
  kind: 'app_advisor',
  chatId: 'chat-watcher-resource-policy',
};

function callerFor(
  trusted: TrustedChatWatcherRecipient,
): ProjectDiscoveryCaller {
  const { destination, recipient } = trusted;
  // Reject inconsistent main-side identities rather than silently switching a
  // delegate's authority or letting a destination decoration create a delegate.
  if (
    (recipient.kind === 'root' && destination.delegationId !== undefined) ||
    (recipient.kind === 'delegate' &&
      (!recipient.delegationId ||
        (destination.delegationId !== undefined &&
          destination.delegationId !== recipient.delegationId)))
  ) {
    throw new ChatWatcherAccessError('runtime_unavailable');
  }
  return isBotProjectId(destination.projectId)
    ? { kind: 'app_advisor', chatId: destination.chatId }
    : {
        kind: 'project_agent',
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
      };
}

function sameOwner(
  left: ProjectOwnerContext | null,
  right: ProjectOwnerContext | null,
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.kind === right.kind &&
    (left.kind === 'personal' ||
      (right.kind === 'organization' &&
        left.organizationId.toLowerCase() ===
          right.organizationId.toLowerCase()))
  );
}

class AccountChangedDuringRead extends Error {}
class PrimaryChangedDuringRead extends Error {}

/** Every await drains already queued account transitions before using its result. */
async function coherentRead<T>(
  epoch: number,
  read: () => Promise<T>,
): Promise<T> {
  const result = await read().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  const service = getWorkspaceContextService();
  await service.whenIdle();
  if (service.accountEpoch() !== epoch) throw new AccountChangedDuringRead();
  if (!result.ok) throw result.error;
  return result.value;
}

async function beginRead(): Promise<number> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return service.accountEpoch();
}

function assertLiveScope(projectId: string, taskId?: string): void {
  if (isRetiredPlanChatScope(projectId))
    throw new ChatWatcherAccessError('runtime_unavailable');
  if (taskId === undefined) return;
  if (
    taskId === COWORK_HOME_WORKTREE_ID ||
    isWorkspaceTargetRemovalPending(projectId, taskId)
  ) {
    throw new ChatWatcherAccessError('runtime_unavailable');
  }
  assertWorkspaceTargetRuntimeStartAllowed(projectId, taskId);
}

async function requireBotWorkspaceForProjectId(
  projectId: string,
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId) {
    await ensureBotRegistryLoaded?.();
    requireBotWorkspace(botId);
  }
}

function assertBotLiveScope(
  bot: { botId: string; projectId: string; kind: string },
  address: { taskId?: string; chatId?: string },
): void {
  const { taskId } = address;
  if (taskId === COWORK_HOME_WORKTREE_ID) {
    // A custom Bot's home, or a chat in the Orchestrator's home while it has
    // a Primary (Bots on, BOTS-20 slice 3; chat tabs beside the Primary,
    // owner decision 2026-12-03); never the Orchestrator's home as a whole.
    if (
      bot.kind !== 'custom' &&
      (address.chatId === undefined ||
        !isBotPrimaryScopeTask(bot.botId, taskId))
    )
      throw new ChatWatcherAccessError('runtime_unavailable');
    assertLiveScope(bot.projectId);
    return;
  }
  assertLiveScope(bot.projectId, taskId);
}

type ResourceTargetSample = {
  target: ResolvedChatWatcherTarget;
  primaryRevision?: number;
  taskMembershipId?: string;
};

function resolvePrimaryAliasTarget(
  target: ResolvedChatWatcherTarget,
): ResourceTargetSample {
  if (
    target.kind !== 'bot' ||
    !('chatId' in target.address) ||
    !isBotPrimaryAlias(target.address.chatId)
  )
    return { target };

  const resolution = resolveBotPrimaryAddress(target.address);
  if (resolution.kind !== 'primary')
    throw new ChatWatcherAccessError('runtime_unavailable');
  return {
    target: { kind: 'bot', address: resolution.address },
    primaryRevision: resolution.primary.revision,
    ...(target.address.taskId !== COWORK_HOME_WORKTREE_ID
      ? { taskMembershipId: target.address.taskId }
      : {}),
  };
}

async function prepareResourceTarget(
  target: ResolvedChatWatcherTarget,
): Promise<ResourceTargetSample> {
  if (target.kind === 'bot') await ensureBotRegistryLoaded?.();
  const sample = resolvePrimaryAliasTarget(target);
  if (sample.target.kind === 'bot')
    requireBotWorkspace(sample.target.address.botId);
  else await requireBotWorkspaceForProjectId(sample.target.address.projectId);
  return sample;
}

function primaryTargetChanged(
  first: ResourceTargetSample,
  latest: ResourceTargetSample,
): boolean {
  if (
    first.primaryRevision === undefined &&
    latest.primaryRevision === undefined
  )
    return false;
  return (
    first.primaryRevision !== latest.primaryRevision ||
    JSON.stringify(first.target.address) !==
      JSON.stringify(latest.target.address)
  );
}

type ResourceSnapshot = {
  binding: string;
  target: ResolvedChatWatcherTarget;
  sourceOwner: ProjectOwnerContext | null;
  resourceIncarnation: string;
  context?: AuthorizedWatcherChatIdentity;
};

/**
 * Discovery's JSON incarnation also contains mutable name/readiness metadata.
 * Project watcher evidence binds only stable identity/generation facts. Apply
 * the same projection to saved evidence so pre-change receipts survive renames;
 * opaque incarnation formats (including bot IDs) retain exact equality.
 */
export function normalizeChatWatcherResourceIncarnation(
  incarnation: string,
): string {
  try {
    const value: unknown = JSON.parse(incarnation);
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !('projectId' in value) ||
      typeof value.projectId !== 'string' ||
      !('type' in value) ||
      typeof value.type !== 'string'
    )
      return incarnation;
    return JSON.stringify({
      projectId: value.projectId,
      owner: 'owner' in value ? value.owner : undefined,
      type: value.type,
      binding: 'binding' in value ? value.binding : undefined,
      createdAt: 'createdAt' in value ? value.createdAt : undefined,
    });
  } catch {
    return incarnation;
  }
}

/** Advisor bypasses caller owner policy, never canonical resource eligibility. */
async function inspectResource(
  sample: ResourceTargetSample,
  epoch: number,
): Promise<ResourceSnapshot> {
  recordWatcherInspectResource();
  const { target } = sample;
  const { address } = target;
  if (target.kind === 'bot' && 'botId' in address) {
    const bot = requireBot(address.botId);
    assertBotLiveScope(bot, address);
    if (sample.taskMembershipId !== undefined)
      assertLiveScope(bot.projectId, sample.taskMembershipId);
    await coherentRead(epoch, () => requireBotAccess(resourceCaller));
    let taskCreatedAt: string | undefined;
    const membershipTaskId =
      sample.taskMembershipId ??
      (address.taskId !== COWORK_HOME_WORKTREE_ID ? address.taskId : undefined);
    if (membershipTaskId !== undefined) {
      const entries = await coherentRead(epoch, () => {
        recordWatcherAccessRead('registry.botEntries');
        return readBotEntries(bot.botId);
      });
      const entry = entries.find(
        (candidate) => candidate.id === membershipTaskId,
      );
      if (!entry || !isBotTaskEligible(entry))
        throw new ChatWatcherAccessError('runtime_unavailable');
      taskCreatedAt = entry.createdAt;
    }
    let context: AuthorizedWatcherChatIdentity | undefined;
    if ('chatId' in address && address.taskId !== undefined) {
      const taskId = address.taskId;
      const chats = await coherentRead(epoch, () => {
        recordWatcherAccessRead('taskSnapshot');
        // The daemon does not serve Bot scopes, so this stays main's
        // committed read, projected as every watcher chat is (CAN-10128).
        return readTaskWatcherChats(bot.projectId, taskId);
      });
      context = watcherChatIdentity(
        bot.projectId,
        taskId,
        chats,
        address.chatId,
      );
      if (!context) throw new ChatWatcherAccessError('runtime_unavailable');
    }
    if (sample.taskMembershipId !== undefined)
      assertLiveScope(bot.projectId, sample.taskMembershipId);
    assertBotLiveScope(bot, address);
    return {
      target,
      sourceOwner: null,
      resourceIncarnation: bot.botId,
      binding: JSON.stringify([
        bot.botId,
        bot.projectId,
        address.taskId ?? null,
        membershipTaskId ?? null,
        taskCreatedAt ?? null,
        'chatId' in address ? address.chatId : null,
        context?.createdAt ?? null,
        sample.primaryRevision ?? null,
      ]),
      ...(context ? { context } : {}),
    };
  }
  if (target.kind !== 'project' || !('projectId' in address))
    throw new ChatWatcherAccessError('migration_required');
  assertLiveScope(address.projectId, address.taskId);
  const project = await coherentRead(epoch, () => {
    recordWatcherAccessRead('identity');
    return requireAuthorizedProjectIdentity(address.projectId, resourceCaller);
  });
  // Policy maps legacy aliases; explicit watcher targets must be canonical.
  if (project.projectId !== address.projectId)
    throw new ChatWatcherAccessError('runtime_unavailable');
  if (project.readiness !== 'ready' || project.synthetic)
    throw new ChatWatcherAccessError('runtime_unavailable');
  if (project.type !== target.projectType)
    throw new ChatWatcherAccessError('migration_required');
  let taskCreatedAt: string | undefined;
  const requestedTaskId = address.taskId;
  if (requestedTaskId !== undefined) {
    let task: { createdAt?: string } | undefined;
    if (project.type === 'cowork')
      task = (
        await coherentRead(epoch, () => {
          recordWatcherAccessRead('registry.coworkEntries');
          return readProjectEntries(address.projectId);
        })
      ).entries.find(
        (candidate) =>
          candidate.id === requestedTaskId &&
          isDiscoverableWorkEntry(candidate),
      );
    else {
      const worktree = await coherentRead(epoch, () => {
        recordWatcherAccessRead('registry.worktrees');
        return readProjectWorktree(address.projectId, requestedTaskId);
      });
      task =
        worktree && isDiscoverableWorktree(worktree) ? worktree : undefined;
    }
    if (!task) throw new ChatWatcherAccessError('runtime_unavailable');
    taskCreatedAt = task.createdAt;
  }
  let context: AuthorizedWatcherChatIdentity | undefined;
  const taskId = address.taskId;
  if ('chatId' in address && taskId !== undefined) {
    const chatAddress = {
      projectId: address.projectId,
      taskId,
      chatId: address.chatId,
    };
    context = await coherentRead(epoch, () => {
      // Its one committed task snapshot read.
      recordWatcherAccessRead('taskSnapshot');
      return resolveAuthorizedWatcherChat(chatAddress, project, {
        id: taskId,
      });
    });
  }
  assertLiveScope(address.projectId, address.taskId);
  const incarnation = normalizeChatWatcherResourceIncarnation(
    project.incarnation,
  );
  return {
    target,
    sourceOwner: project.owner,
    resourceIncarnation: incarnation,
    binding: JSON.stringify([
      incarnation,
      address.taskId ?? null,
      taskCreatedAt ?? null,
      context?.createdAt ?? null,
    ]),
    ...(context ? { context } : {}),
  };
}

function failureReason(error: unknown): ChatWatcherAvailability {
  if (error instanceof ChatWatcherAccessError) return error.reason;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'advisor_access_disabled'
  ) {
    return 'advisor_access_disabled';
  }
  return 'runtime_unavailable';
}

export async function requireChatWatcherBotAccess(
  recipient: TrustedChatWatcherRecipient,
): Promise<void> {
  try {
    await requireBotAccess(callerFor(recipient));
  } catch (error) {
    throw new ChatWatcherAccessError(failureReason(error));
  }
}

export async function captureChatWatcherBotAdmission(
  recipient: TrustedChatWatcherRecipient,
): Promise<BotAdmissionCapture> {
  try {
    return await captureBotEffectAdmission({ caller: callerFor(recipient) });
  } catch (error) {
    throw new ChatWatcherAccessError(failureReason(error));
  }
}

/**
 * Current eligibility is sampled twice around caller policy. Comparing stable
 * resource facts catches owner/parent recreation without an account event;
 * runtime state, activity and transcript revision deliberately are not bindings.
 * Reinvoke after enrichment and at each delivery ingress, never cache an allow.
 */
export async function decideChatWatcherAccess(
  recipient: TrustedChatWatcherRecipient,
  target: ResolvedChatWatcherTarget,
  evidence?: ChatWatcherEvidence,
): Promise<ChatWatcherAccessDecision> {
  const effectTarget = resolveBotEffectTarget(target.address);
  if (effectTarget.kind === 'unresolved')
    return { allowed: false, reason: 'runtime_unavailable' };
  const botScoped =
    target.kind === 'bot' ||
    isBotProjectId(target.address.projectId) ||
    isBotProjectId(recipient.destination.projectId);
  // Account refreshes and Primary handoffs invalidate one sample, not the
  // durable event. A handoff retries against the new alias target.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const caller = callerFor(recipient);
      const capture = botScoped
        ? await captureChatWatcherBotAdmission(recipient)
        : undefined;
      const accountEpoch = capture?.access.accountEpoch ?? (await beginRead());
      const firstSample = await prepareResourceTarget(target);
      const first = await inspectResource(firstSample, accountEpoch);
      const owner = await coherentRead(accountEpoch, () =>
        getCallerOwner(caller),
      );
      if (
        first.target.kind === 'project' &&
        caller.kind !== 'app_advisor' &&
        !sameOwner(owner, first.sourceOwner)
      )
        throw new ChatWatcherAccessError('owner_boundary');
      const latestSample = await prepareResourceTarget(target);
      if (botScoped)
        await coherentRead(accountEpoch, () => requireBotAccess(caller));
      const latest = await inspectResource(latestSample, accountEpoch);
      if (primaryTargetChanged(firstSample, latestSample))
        throw new PrimaryChangedDuringRead();
      const latestOwner = await coherentRead(accountEpoch, () =>
        getCallerOwner(caller),
      );
      if (
        !sameOwner(owner, latestOwner) ||
        !sameOwner(first.sourceOwner, latest.sourceOwner) ||
        first.binding !== latest.binding
      )
        throw new ChatWatcherAccessError('runtime_unavailable');
      if (evidence) {
        if (!sameOwner(evidence.sourceOwner, latest.sourceOwner))
          throw new ChatWatcherAccessError('owner_boundary');
        if (
          evidence.resourceIncarnation !== undefined &&
          normalizeChatWatcherResourceIncarnation(
            evidence.resourceIncarnation,
          ) !== latest.resourceIncarnation
        )
          throw new ChatWatcherAccessError('migration_required');
      }
      const finalSample = await prepareResourceTarget(target);
      if (primaryTargetChanged(latestSample, finalSample))
        throw new PrimaryChangedDuringRead();
      if (botScoped) await requireBotAccess(caller);
      if (getWorkspaceContextService().accountEpoch() !== accountEpoch)
        throw new AccountChangedDuringRead();
      if (
        finalSample.primaryRevision !== undefined &&
        primaryTargetChanged(finalSample, resolvePrimaryAliasTarget(target))
      )
        throw new PrimaryChangedDuringRead();
      if (finalSample.target.kind === 'bot') {
        const bot = requireBot(finalSample.target.address.botId);
        assertBotLiveScope(bot, finalSample.target.address);
      } else
        assertLiveScope(
          finalSample.target.address.projectId,
          finalSample.target.address.taskId,
        );
      const admissions: BotEffectAdmission[] = [];
      const destinationBotId = botIdForProjectId(
        recipient.destination.projectId,
      );
      if (destinationBotId && capture) {
        const destination = resolveBotPrimaryAddress({
          botId: destinationBotId,
          taskId: recipient.destination.worktreeId,
          chatId: recipient.destination.chatId,
        });
        admissions.push(
          capture.withBot(
            destinationBotId,
            destination.kind === 'primary' ? destination.primary : undefined,
          ),
        );
      }
      const address = finalSample.target.address;
      if (capture && 'botId' in address) {
        const primary =
          'chatId' in address ? resolveBotPrimaryAddress(address) : undefined;
        admissions.push(
          capture.withBot(
            address.botId,
            primary?.kind === 'primary' ? primary.primary : undefined,
          ),
        );
      } else if (capture && 'projectId' in address) {
        const botId = botIdForProjectId(address.projectId);
        if (botId) admissions.push(capture.withBot(botId));
      }
      const botAdmission = combineBotEffectAdmissions(admissions) ?? capture;
      return await runResolvedBotEffect(effectTarget, botAdmission, () => ({
        allowed: true,
        target: finalSample.target,
        sourceOwner: latest.sourceOwner,
        resourceIncarnation: latest.resourceIncarnation,
        ...(finalSample.primaryRevision !== undefined
          ? {
              primaryAlias: {
                alias: true,
                primaryRevision: finalSample.primaryRevision,
              },
            }
          : {}),
        ...(latest.context ? { context: latest.context } : {}),
        caller,
        accountEpoch,
        ...(botAdmission ? { botAdmission } : {}),
      }));
    } catch (error) {
      if (
        error instanceof AccountChangedDuringRead ||
        error instanceof PrimaryChangedDuringRead
      )
        continue;
      if (error instanceof WatcherChatUnreadableError)
        return {
          allowed: false,
          reason: failureReason(error),
          stateUnreadable: true,
        };
      return { allowed: false, reason: failureReason(error) };
    }
  }
  return { allowed: false, reason: 'runtime_unavailable' };
}

/** Resolves main-owned project type and verifies the complete live parent chain. */
export async function resolveChatWatcherTarget(
  entry: CanonicalChatWatcherEntry,
  recipient?: TrustedChatWatcherRecipient,
): Promise<ResolvedChatWatcherTarget> {
  const entryTarget = entry.target;
  const botScoped =
    'botId' in entryTarget || isBotProjectId(entryTarget.projectId);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (botScoped && recipient) await requireChatWatcherBotAccess(recipient);
      const epoch = await beginRead();
      let target: ResolvedChatWatcherTarget;
      if ('projectId' in entryTarget) {
        const project = await coherentRead(epoch, () => {
          recordWatcherAccessRead('identity');
          return requireAuthorizedProjectIdentity(
            entryTarget.projectId,
            resourceCaller,
          );
        });
        target = {
          kind: 'project',
          projectType: project.type,
          address: entryTarget,
        };
      } else target = { kind: 'bot', address: entryTarget };
      const firstSample = await prepareResourceTarget(target);
      const first = await inspectResource(firstSample, epoch);
      const latestSample = await prepareResourceTarget(target);
      const latest = await inspectResource(latestSample, epoch);
      if (primaryTargetChanged(firstSample, latestSample))
        throw new PrimaryChangedDuringRead();
      if (
        first.binding !== latest.binding ||
        !sameOwner(first.sourceOwner, latest.sourceOwner)
      )
        throw new ChatWatcherAccessError('runtime_unavailable');
      const finalSample = await prepareResourceTarget(target);
      if (primaryTargetChanged(latestSample, finalSample))
        throw new PrimaryChangedDuringRead();
      if (botScoped && recipient) {
        await requireChatWatcherBotAccess(recipient);
        if (getWorkspaceContextService().accountEpoch() !== epoch)
          throw new AccountChangedDuringRead();
        if (
          primaryTargetChanged(finalSample, resolvePrimaryAliasTarget(target))
        )
          throw new PrimaryChangedDuringRead();
      }
      return target;
    } catch (error) {
      if (
        error instanceof PrimaryChangedDuringRead ||
        error instanceof AccountChangedDuringRead
      )
        continue;
      if (
        botScoped &&
        recipient &&
        !(
          error instanceof ChatWatcherAccessError &&
          error.reason === 'advisor_access_disabled'
        )
      )
        await requireChatWatcherBotAccess(recipient);
      throw new ChatWatcherAccessError(failureReason(error));
    }
  }
  throw new ChatWatcherAccessError('runtime_unavailable');
}

/**
 * Historical rows remain untouched. Resolve live cowork metadata through the
 * dispatcher, never assume task=chat or accept an archive-only match. Multiple
 * live parents are corruption, not permission to pick the first one.
 */
export async function resolveLegacyChatWatcher(
  legacy: UnresolvedLegacyChatWatcher,
): Promise<LegacyChatWatcherAccessResolution> {
  try {
    await requireBotWorkspaceForProjectId(legacy.target.projectId);
    const epoch = await beginRead();
    const project = await coherentRead(epoch, () => {
      recordWatcherAccessRead('identity');
      return requireAuthorizedProjectIdentity(
        legacy.target.projectId,
        resourceCaller,
      );
    });
    let address: ResolvedChatWatcherTarget & { kind: 'project' };
    if (legacy.trigger === 'standalone_chat_completion') {
      if (project.type !== 'cowork')
        return { ok: false, reason: 'migration_required' };
      const tasks = await coherentRead(epoch, () => {
        recordWatcherAccessRead('registry.taskIds');
        return listDiscoverableTaskIds(project.projectId, 'cowork');
      });
      const matches: string[] = [];
      for (const taskId of tasks) {
        assertLiveScope(project.projectId, taskId);
        const snapshot = await coherentRead(epoch, () => {
          recordWatcherAccessRead('taskSnapshot');
          return readCommittedTaskSnapshot(project.projectId, taskId);
        });
        if (
          snapshot.tabsFile.tabs.some(
            (tab) => tab.kind !== 'file' && tab.id === legacy.target.chatId,
          )
        )
          matches.push(taskId);
      }
      if (matches.length !== 1)
        return { ok: false, reason: 'migration_required' };
      address = {
        kind: 'project',
        projectType: project.type,
        address: {
          projectId: project.projectId,
          taskId: matches[0],
          chatId: legacy.target.chatId,
        },
      };
    } else if (legacy.trigger === 'standalone_new_chat_started') {
      address = {
        kind: 'project',
        projectType: project.type,
        address: { projectId: project.projectId },
      };
    } else {
      address = {
        kind: 'project',
        projectType: project.type,
        address: {
          projectId: project.projectId,
          taskId: legacy.target.worktreeId,
          ...('chatId' in legacy.target
            ? { chatId: legacy.target.chatId }
            : {}),
        },
      };
    }
    const canonical = legacyChatWatcherToCanonical(legacy, address);
    if (!canonical.ok) return canonical;
    const target = await coherentRead(epoch, () =>
      resolveChatWatcherTarget(canonical.entry),
    );
    return { ok: true, entry: canonical.entry, target };
  } catch {
    return { ok: false, reason: 'migration_required' };
  }
}
