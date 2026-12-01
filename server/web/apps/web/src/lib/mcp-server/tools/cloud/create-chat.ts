import type { ChatSettings } from '@canopy/protocol/portable-tasks';
import type { CreateCloudChatForActorInput } from '@/lib/cloud/cloud-chat-create-for-actor';
import {
  managedChatProviderModelInputError,
  managedPlanModeRefusal,
} from './chat-settings';
import { toolError, type ToolError } from '../../tool-errors';
import {
  liveWorktreeRootChatId,
  type LiveRootChatReader,
} from './live-root-chat';

type ActorChatSettings = Pick<
  CreateCloudChatForActorInput,
  'modelDefinitionId' | 'modelSelectionMode' | 'thinkingLevel' | 'fastMode'
>;

type ManagedTaskBindingSource =
  | {
      readonly kind: 'worktree';
      readonly row: { readonly id: number; readonly externalId: string };
    }
  | {
      readonly kind: 'work_entry';
      readonly row: { readonly ownerChat: { readonly externalId: string } };
    };

export type ManagedTaskChatBinding =
  | { readonly worktreeId: string; readonly taskChatExternalId?: string }
  | { readonly taskChatExternalId: string };

export type ManagedChatSettingsResult =
  | { readonly ok: true; readonly settings: ActorChatSettings }
  | { readonly ok: false; readonly error: ToolError };

function unavailableSettings(): ManagedChatSettingsResult {
  return {
    ok: false,
    error: toolError(
      'capability_missing',
      'One or more requested chat settings are not available for this tool.',
    ),
  };
}

/**
 * Binds each new chat to its task. A worktree's new chat joins its live root
 * chat as a tab; it claims the root only when no root chat is live.
 */
export async function managedTaskChatBinding(
  task: ManagedTaskBindingSource,
  db: LiveRootChatReader,
): Promise<ManagedTaskChatBinding> {
  if (task.kind !== 'worktree') {
    return { taskChatExternalId: task.row.ownerChat.externalId };
  }
  const root = await liveWorktreeRootChatId(db, task.row.id);
  return root === null
    ? { worktreeId: task.row.externalId }
    : { worktreeId: task.row.externalId, taskChatExternalId: root };
}

/** Settings supported by the current new-chat service, without silent drops. */
export function managedTaskChatSettings(
  settings: ChatSettings | undefined,
): ManagedChatSettingsResult {
  const planModeError = managedPlanModeRefusal(settings);
  if (planModeError !== null) return { ok: false, error: planModeError };
  const providerModelError = managedChatProviderModelInputError(settings);
  if (providerModelError !== null) {
    return { ok: false, error: providerModelError };
  }
  if (settings?.speed === 'ultrafast' || settings?.thinkingLevel === 'ultra') {
    return unavailableSettings();
  }
  if (settings?.auto === true && settings.model !== undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Choose either an automatic model or a specific model, not both.',
      ),
    };
  }
  return {
    ok: true,
    settings: {
      ...(settings?.model === undefined
        ? {}
        : { modelDefinitionId: settings.model }),
      ...(settings?.auto === true ? { modelSelectionMode: 'auto' } : {}),
      ...(settings?.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: settings.thinkingLevel }),
      ...(settings?.speed === undefined
        ? {}
        : { fastMode: settings.speed === 'fast' }),
    },
  };
}
