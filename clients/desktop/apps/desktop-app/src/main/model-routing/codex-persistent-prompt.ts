import type {
  ChatSendMessageRequest,
  ChatSendTurnOverride,
} from '@canopy/desktop-shared/types';
import { isCodexPersistentComposerPrompt } from '@canopy/protocol/remote-control';
import { parseLiveShareQuoteMarker } from '@canopy/protocol/untrusted-quote';
import { isCodexPersistentSendRoute } from '../lib/codex-persistent-route';
import { readCodexSpeedCatalog } from './codex-account-models';
import { LegacyEffortRefusal } from '../remote-control/host/persistent-effort-compatibility';
import {
  PersistentSettingsRefusal,
  preparePersistentSettings,
} from './codex-persistent-settings';

type Selection = Parameters<typeof preparePersistentSettings>[2];
type Verify = Awaited<ReturnType<typeof preparePersistentSettings>>;

// Never serialize account identity or re-interpret editable text. Queue
// rewrites keep the override or carry the original request as callerRequest.
// A restored override with neither cannot prove its original account.
const proofs = new WeakMap<ChatSendTurnOverride, Verify>();

/** A setup or queue wait may outlast the auth cache. Refresh the evidence,
 * keeping the original account and generation bound to the verifier. */
export async function refreshPersistentPromptEvidence(): Promise<void> {
  const auth = await import('../auth/provider-auth-state');
  const status = await auth.getCachedCodexAuthStatusObserved(
    'persistent-chat-dispatch',
  );
  if (!status.authenticated || status.probeFailed)
    throw new PersistentSettingsRefusal();
  await readCodexSpeedCatalog();
}

export function persistentPromptProof(
  request: Pick<ChatSendMessageRequest, 'turnOverride'>,
  callerRequest?: ChatSendMessageRequest,
): Verify | undefined {
  const override = request.turnOverride;
  if (override?.modelConfig?.thinkingLevel !== 'persistent') return undefined;
  const original = callerRequest?.turnOverride;
  const verify = proofs.get(override) ?? (original && proofs.get(original));
  if (!verify) throw new PersistentSettingsRefusal();
  if (original && original !== override) proofs.set(override, verify);
  return verify;
}

export function assertPersistentPromptDispatch(
  request: Selection & Pick<ChatSendMessageRequest, 'turnOverride'>,
  runtimeModel: string | undefined,
  harness: string | undefined,
  effort: string | undefined,
): void {
  const verify = persistentPromptProof(request);
  if (!verify) return;
  if (
    effort !== 'persistent' ||
    harness !== 'codex' ||
    !runtimeModel ||
    runtimeModel !== request.model
  )
    throw new PersistentSettingsRefusal();
  verify(request);
}

export function isPersistentComposerPrompt(
  request: ChatSendMessageRequest,
): boolean {
  return (
    (request.initiationSource === 'user' ||
      request.initiationSource === 'portal') &&
    isCodexPersistentComposerPrompt(request)
  );
}

export async function admitCodexPersistentPrompt(
  scope: { projectId: string; worktreeId: string },
  chatId: string,
  selection: Selection,
  prompt: string,
  legacy?: boolean,
): Promise<{ text: string; turnOverride: ChatSendTurnOverride } | undefined> {
  if (!isCodexPersistentSendRoute(selection)) return undefined;
  if (legacy) throw new LegacyEffortRefusal();
  if (!prompt)
    throw new PersistentSettingsRefusal('Add a prompt after /persistent.');
  // Stripping the command must not create an attachment after quote validation.
  if (parseLiveShareQuoteMarker(prompt))
    throw new PersistentSettingsRefusal(
      'Remove the quoted message to use /persistent.',
    );
  const verify = await preparePersistentSettings(scope, chatId, selection);
  const turnOverride: ChatSendTurnOverride = {
    version: 1,
    modelConfig: { thinkingLevel: 'persistent' },
  };
  proofs.set(turnOverride, verify);
  return { text: prompt, turnOverride };
}
