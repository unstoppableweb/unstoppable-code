import {
  appChatSurfaceOf,
  isServedTurnSurface,
} from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { isAiCreditsRoutingInEffect } from '@canopy/core-runtime/node/chat/state/lib/ai-credits-routing';
import type {
  CoreChatCopilotTurn,
  CoreChatCopilotTurnReason,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { CopilotSignInReason } from './agent-copilot-turn-source';
import type { ChatTab } from './chat-turn-dispatch-match';

export interface CopilotTurnScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export type CopilotTurnChat = Pick<
  ChatTab,
  'executionContext' | 'aiCreditsRouting'
>;

export type DaemonCopilotTurnAvailability = (
  scope: CopilotTurnScope,
  chat: CopilotTurnChat | undefined,
) => Promise<CoreChatCopilotTurn>;

type SignInPreferences = Pick<
  PreferencesData,
  'copilotEnabled' | 'copilotVaultSelection'
>;

export function copilotSignInReason(
  { copilotEnabled, copilotVaultSelection: selection }: SignInPreferences,
  hasVault: boolean,
): CopilotSignInReason | undefined {
  if (selection === undefined)
    return copilotEnabled === true ? 'sign_in_in_app' : 'signed_out';
  if (selection === null) return 'sign_in_unread';
  if (selection.state === 'prepared') return 'sign_in_pending';
  if (selection.state === 'disabled' || copilotEnabled !== true)
    return 'signed_out';
  return hasVault ? undefined : 'sign_in_unread';
}

export function copilotSurfaceServed(scope: CopilotTurnScope): boolean {
  return (
    scope.workspaceId !== PIPELINE_EDITOR_PROJECT_ID &&
    isServedTurnSurface(scope, appChatSurfaceOf(scope) ?? 'worktree')
  );
}

export async function readCopilotSignInReason(
  readPreferences: () => Promise<SignInPreferences> | undefined,
  hasVault: boolean,
): Promise<CopilotSignInReason | undefined> {
  try {
    const preferences = await readPreferences();
    return preferences
      ? copilotSignInReason(preferences, hasVault)
      : 'sign_in_unread';
  } catch {
    return 'sign_in_unread';
  }
}

export function createDaemonCopilotTurnAvailability(options: {
  readonly readPreferences: () => Promise<SignInPreferences> | undefined;
  readonly hasVault: () => boolean;
  readonly vaultReason: () => Promise<CopilotSignInReason | undefined>;
  readonly lentReason?: () => Promise<CopilotSignInReason | undefined>;
  readonly isInstalled: () => Promise<boolean>;
  readonly log: (reasons: readonly CoreChatCopilotTurnReason[]) => void;
}): DaemonCopilotTurnAvailability {
  return async (scope, chat) => {
    const place = await readCopilotSignInReason(
      options.readPreferences,
      options.hasVault(),
    );
    const signIn =
      place === undefined
        ? await options.vaultReason()
        : place === 'sign_in_in_app' && options.lentReason
          ? await options.lentReason()
          : place;
    const installed = await options.isInstalled().catch(() => false);
    const owner = chat?.executionContext;
    const reasons: CoreChatCopilotTurnReason[] = [
      ...(signIn ? [signIn] : []),
      ...(installed ? [] : (['agent_not_installed'] as const)),
      ...((owner != null && owner !== 'personal') ||
      isAiCreditsRoutingInEffect(chat?.aiCreditsRouting, { now: Date.now() })
        ? (['other_payer'] as const)
        : []),
      ...(copilotSurfaceServed(scope) ? [] : (['surface_not_served'] as const)),
    ];
    if (reasons.length === 0) return { kind: 'available' };
    options.log(reasons);
    return { kind: 'unavailable', reasons };
  };
}
