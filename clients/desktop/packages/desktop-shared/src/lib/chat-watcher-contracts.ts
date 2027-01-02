import {
  botChatWatcherAddressSchema,
  botChatWatcherScopeSchema,
  projectChatWatcherAddressSchema,
  projectChatWatcherScopeSchema,
  type CanonicalChatWatcherEntry,
  type CanonicalChatWatcherTrigger,
} from '@canopy/agent-actions';
import type {
  AppAdvisorWatcherDestination,
  AppAdvisorWatcherStatus,
  AppAdvisorWatcherSummary,
  ChatWatcherAvailability,
  ChatWatcherHeldOutcome,
  PublicChatWatcherTargetKind,
  SetupAppAdvisorWatchersInput,
} from '../types';
import type {
  CanonicalChatAddress,
  CanonicalChatTerminalEvent,
} from '@canopy/protocol/app-advisor-watchers/chat-watchers';
import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { ProjectChatAddress, ProjectType } from './project-discovery';
import type { BotChatAddress } from './bot-discovery';

export type {
  ChatWatcherAvailability,
  ChatWatcherHeldOutcome,
  PublicChatWatcherTargetKind,
} from '../types';
export type { ProjectChatAddress } from './project-discovery';
export type { BotChatAddress } from './bot-discovery';
export type {
  CanonicalChatAddress,
  CanonicalChatEvent,
  CanonicalChatStartedEvent,
  CanonicalChatTerminalEvent,
  ChatObservationCursor,
  ChatTerminalDisposition,
  ChatTerminalEndReason,
  ChatWatcherEvidence,
} from '@canopy/protocol/app-advisor-watchers/chat-watchers';

export {
  CANONICAL_CHAT_WATCHER_TRIGGERS,
  type CanonicalChatWatcherTrigger,
  projectChatWatcherAddressSchema,
  projectChatWatcherScopeSchema,
  botChatWatcherAddressSchema,
  botChatWatcherScopeSchema,
  projectTaskChatCompletionWatcherSchema,
  projectNewChatStartedWatcherSchema,
  botTaskChatCompletionWatcherSchema,
  botNewChatStartedWatcherSchema,
  canonicalChatWatcherEntrySchema,
  type CanonicalChatWatcherEntry,
  canonicalChatWatcherEnvelopeSchema,
  isCanonicalChatWatcherTrigger,
  containsCanonicalChatWatcher,
  chatWatcherSetupSchema,
  canonicalChatWatcherEntryJsonSchema,
  extendChatWatcherSetupJsonSchema,
} from '@canopy/agent-actions';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type LegacyMetadata = {
  label?: string;
  followUpInstruction?: string;
  allowDuplicate?: boolean;
};
export type UnresolvedLegacyWorktreeChatCompletion = LegacyMetadata & {
  trigger: 'worktree_chat_completion';
  target: {
    kind: 'worktree_chat';
    projectId: string;
    worktreeId: string;
    chatId: string;
  };
  armForNextCompletion?: boolean;
};
export type UnresolvedLegacyStandaloneChatCompletion = LegacyMetadata & {
  trigger: 'standalone_chat_completion';
  target: { kind: 'standalone_chat'; projectId: string; chatId: string };
  armForNextCompletion?: boolean;
};
export type UnresolvedLegacyWorktreeNewChatStarted = LegacyMetadata & {
  trigger: 'worktree_new_chat_started';
  target: {
    kind: 'worktree_chat_scope';
    projectId: string;
    worktreeId: string;
  };
};
export type UnresolvedLegacyStandaloneNewChatStarted = LegacyMetadata & {
  trigger: 'standalone_new_chat_started';
  target: { kind: 'standalone_chat_project'; projectId: string };
};
export type UnresolvedLegacyChatWatcher =
  | UnresolvedLegacyWorktreeChatCompletion
  | UnresolvedLegacyStandaloneChatCompletion
  | UnresolvedLegacyWorktreeNewChatStarted
  | UnresolvedLegacyStandaloneNewChatStarted;

export type ProjectChatScope = { projectId: string; taskId?: string };
export type BotChatScope = { botId: string; taskId?: string };
export type ResolvedChatWatcherTarget =
  | {
      kind: 'project';
      projectType: ProjectType;
      address: ProjectChatAddress | ProjectChatScope;
    }
  | { kind: 'bot'; address: BotChatAddress | BotChatScope };

export function chatTerminalLifecycle(
  data: unknown,
): Pick<CanonicalChatTerminalEvent, 'endReason' | 'resumesInputIds'> {
  if (!isRecord(data)) return {};
  const resumes = Array.isArray(data.canopy_turn_resumes)
    ? data.canopy_turn_resumes.filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
    : [];
  return {
    ...(data.canopy_turn_unaccepted === true
      ? { endReason: 'unaccepted' as const }
      : data.canopy_turn_abandoned === true
        ? { endReason: 'abandoned' as const }
        : {}),
    ...(resumes.length > 0 ? { resumesInputIds: resumes } : {}),
  };
}

export type ChatWatcherStore =
  | { store: 'v1'; legacy: UnresolvedLegacyChatWatcher }
  | { store: 'sidecar' };

export function storeFor(
  trigger: CanonicalChatWatcherTrigger,
  target: ResolvedChatWatcherTarget,
): ChatWatcherStore {
  if (target.kind === 'bot') {
    if (
      trigger !== 'bot_task_chat_completion' &&
      trigger !== 'bot_new_chat_started'
    )
      throw new Error('Trigger/address mismatch');
    if (trigger === 'bot_task_chat_completion')
      botChatWatcherAddressSchema.parse(target.address);
    else botChatWatcherScopeSchema.parse(target.address);
    return { store: 'sidecar' };
  }
  const address = target.address;
  if (trigger === 'project_task_chat_completion') {
    const chat = projectChatWatcherAddressSchema.parse(address);
    return target.projectType === 'code'
      ? {
          store: 'v1',
          legacy: {
            trigger: 'worktree_chat_completion',
            target: {
              kind: 'worktree_chat',
              projectId: chat.projectId,
              worktreeId: chat.taskId,
              chatId: chat.chatId,
            },
          },
        }
      : {
          store: 'v1',
          legacy: {
            trigger: 'standalone_chat_completion',
            target: {
              kind: 'standalone_chat',
              projectId: chat.projectId,
              chatId: chat.chatId,
            },
          },
        };
  }
  if (trigger !== 'project_new_chat_started')
    throw new Error('Trigger/address mismatch');
  const scope = projectChatWatcherScopeSchema.parse(address);
  if (target.projectType === 'code' && scope.taskId !== undefined) {
    return {
      store: 'v1',
      legacy: {
        trigger: 'worktree_new_chat_started',
        target: {
          kind: 'worktree_chat_scope',
          projectId: scope.projectId,
          worktreeId: scope.taskId,
        },
      },
    };
  }
  if (target.projectType === 'cowork' && scope.taskId === undefined) {
    return {
      store: 'v1',
      legacy: {
        trigger: 'standalone_new_chat_started',
        target: { kind: 'standalone_chat_project', projectId: scope.projectId },
      },
    };
  }
  return { store: 'sidecar' };
}

export type LegacyChatWatcherResolution =
  | { ok: true; entry: CanonicalChatWatcherEntry }
  | { ok: false; reason: 'migration_required' };

export function legacyChatWatcherToCanonical(
  legacy: UnresolvedLegacyChatWatcher,
  resolved: ResolvedChatWatcherTarget,
): LegacyChatWatcherResolution {
  if (resolved.kind !== 'project')
    return { ok: false, reason: 'migration_required' };
  const completion =
    legacy.trigger === 'worktree_chat_completion' ||
    legacy.trigger === 'standalone_chat_completion';
  const trigger = completion
    ? 'project_task_chat_completion'
    : 'project_new_chat_started';
  let encoding: ChatWatcherStore;
  try {
    encoding = storeFor(trigger, resolved);
  } catch {
    return { ok: false, reason: 'migration_required' };
  }
  if (encoding.store !== 'v1' || encoding.legacy.trigger !== legacy.trigger)
    return { ok: false, reason: 'migration_required' };
  const expected = encoding.legacy.target;
  const actual = legacy.target;
  if (
    expected.kind !== actual.kind ||
    expected.projectId !== actual.projectId ||
    ('worktreeId' in expected &&
      (!('worktreeId' in actual) ||
        actual.worktreeId !== expected.worktreeId)) ||
    ('chatId' in expected &&
      (!('chatId' in actual) || actual.chatId !== expected.chatId))
  ) {
    return { ok: false, reason: 'migration_required' };
  }
  const common = {
    label: legacy.label,
    followUpInstruction: legacy.followUpInstruction,
    allowDuplicate: legacy.allowDuplicate,
  };
  if (
    completion &&
    'chatId' in resolved.address &&
    resolved.address.taskId !== undefined
  ) {
    return {
      ok: true,
      entry: {
        ...common,
        trigger: 'project_task_chat_completion',
        target: resolved.address,
        armForNextCompletion: legacy.armForNextCompletion,
      },
    };
  }
  if (!completion)
    return {
      ok: true,
      entry: {
        ...common,
        trigger: 'project_new_chat_started',
        target: resolved.address,
      },
    };
  return { ok: false, reason: 'migration_required' };
}

export function canonicalChatWatcherEquivalenceKey(
  entry: CanonicalChatWatcherEntry,
  recipientKey = '',
): string {
  const target = entry.target;
  return JSON.stringify([
    recipientKey,
    entry.trigger,
    'projectId' in target ? target.projectId : target.botId,
    target.taskId ?? null,
    'chatId' in target ? target.chatId : null,
  ]);
}
export function publicTargetKind(
  trigger: CanonicalChatWatcherTrigger,
): PublicChatWatcherTargetKind {
  switch (trigger) {
    case 'project_task_chat_completion':
      return 'project_task_chat';
    case 'project_new_chat_started':
      return 'project_chat_scope';
    case 'bot_task_chat_completion':
      return 'bot_task_chat';
    case 'bot_new_chat_started':
      return 'bot_chat_scope';
  }
}

export interface ActiveChatInputProvider {
  getActiveChatInput(address: CanonicalChatAddress): Promise<{
    inputId?: string;
    state: 'active' | 'pending' | 'idle' | 'unknown';
  }>;
}
export type WatcherDeliveryIngressCheck = (
  deliveryId: string,
  target: CanonicalChatAddress | null,
) => Promise<{ allowed: true } | ({ allowed: false } & ChatWatcherHeldOutcome)>;
export type TrustedChatWatcherRecipient = {
  destination: AppAdvisorWatcherDestination;
  recipient: { kind: 'root' } | { kind: 'delegate'; delegationId: string };
};
export type CanonicalChatWatcherSetupInput = TrustedChatWatcherRecipient & {
  watchers: Array<
    CanonicalChatWatcherEntry | SetupAppAdvisorWatchersInput['watchers'][number]
  >;
  createdByToolUseId?: string;
  chatTurn: boolean;
  startedByBots?: BotModeOrigins;
};
export type CanonicalChatWatcherProjection = {
  id: string;
  trigger: CanonicalChatWatcherTrigger;
} & (
  | {
      availability: ChatWatcherAvailability;
      target?: never;
      targetKind?: never;
      label?: never;
      followUpInstruction?: never;
      deliveryError?: never;
      status?: never;
    }
  | {
      availability?: never;
      status: AppAdvisorWatcherStatus;
      target: CanonicalChatWatcherEntry['target'];
      targetKind: PublicChatWatcherTargetKind;
      label: string;
      followUpInstruction?: string;
      createdAt: string;
      completedAt?: string;
      firedAt?: string;
      deliveryError?: string;
    }
);
export type CanonicalChatWatcherSetupResult =
  | {
      ok: true;
      results: Array<{
        status: 'created' | 'deduped';
        watcher: CanonicalChatWatcherProjection | AppAdvisorWatcherSummary;
      }>;
    }
  | {
      ok: false;
      code:
        | 'not_found'
        | 'unsupported'
        | 'invalid_arguments'
        | ChatWatcherAvailability;
      error: string;
      rejectedIndex?: number;
    };
export interface CanonicalChatWatcherService {
  setupCanonicalChatWatchers(
    input: CanonicalChatWatcherSetupInput,
  ): Promise<CanonicalChatWatcherSetupResult>;
  projectCanonicalChatWatchers(
    recipient: TrustedChatWatcherRecipient,
  ): Promise<CanonicalChatWatcherProjection[]>;
}
