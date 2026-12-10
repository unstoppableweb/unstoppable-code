'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type JSX,
} from 'react';
import type {
  VoiceModeClient,
  VoiceModeComposer,
  VoiceModeSnapshot,
} from '@canopy/app-core/client';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  VoiceModeButton,
  VoiceModeComposerRow,
  useOverlayEscape,
  type ComposerSendButtonTapTarget,
} from '@canopy/ui-shared/components';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';

const IDLE_SNAPSHOT: VoiceModeSnapshot = {
  key: null,
  phase: 'idle',
  percent: null,
  liveText: '',
  failure: null,
  failureKey: null,
};
const noSubscription = (): (() => void) => () => undefined;

/** The composer key voice mode uses for a chat. */
export function voiceModeComposerKey(target: VoiceChatTarget | null): string {
  return target === null
    ? 'home'
    : JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

/** Voice mode's state, as one composer sees it. */
export interface ComposerVoiceMode {
  readonly client: VoiceModeClient;
  readonly composer: VoiceModeComposer;
  /** Voice mode runs in this composer now. */
  readonly active: boolean;
  readonly snapshot: VoiceModeSnapshot;
  /** Why voice mode last ended early here, or null. */
  readonly failure: string | null;
}

/**
 * The host's voice mode while it offers it in a composer for `target`, or
 * null: a host without the `voiceMode` capability, one that doesn't offer it
 * there now (its flag is off, or the chat's computer can't take a call), or
 * a composer that doesn't offer it (`offered`: false). Follows the host as
 * that changes.
 */
function useOfferedVoiceMode(
  target: VoiceChatTarget | null,
  offered: boolean,
): VoiceModeClient | null {
  const canopy = useOptionalCanopyClient();
  const client =
    canopy?.capabilities.voiceMode === true ? (canopy.voiceMode ?? null) : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      client ? client.subscribeOffers(listener) : noSubscription(),
    [client],
  );
  const offers = useSyncExternalStore(
    subscribe,
    () => offered && client?.offers(target) === true,
    () => false,
  );
  return offers ? client : null;
}

/**
 * Voice mode for one composer (CAN-8468), or null where the host doesn't
 * offer it (see `useOfferedVoiceMode`) or the composer doesn't
 * (`offered`: false).
 * `target` is the composer's chat, or null on Home. Keeps the composer's
 * session alive while it shows, and ends it on Esc.
 */
export function useComposerVoiceMode(
  target: VoiceChatTarget | null,
  offered = true,
): ComposerVoiceMode | null {
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  const composer = useMemo<VoiceModeComposer>(() => {
    const chat =
      projectId === undefined ||
      worktreeId === undefined ||
      chatId === undefined
        ? null
        : { projectId, worktreeId, chatId };
    return { key: voiceModeComposerKey(chat), target: chat };
  }, [projectId, worktreeId, chatId]);
  const client = useOfferedVoiceMode(composer.target, offered);
  const subscribe = useCallback(
    (listener: () => void) =>
      client ? client.subscribe(listener) : noSubscription(),
    [client],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => client?.snapshot() ?? IDLE_SNAPSHOT,
    () => IDLE_SNAPSHOT,
  );
  useEffect(
    () => (client ? client.attach(composer) : undefined),
    [client, composer],
  );
  const active = client !== null && snapshot.key === composer.key;
  // Esc ends voice mode from anywhere in the window. It joins the shared
  // Escape stack on the page layer, below any dialog, sheet or drawer, so
  // those still take Esc first; and Esc-Esc cancelling the chat's turn waits
  // until voice mode has ended. Like any page-level Escape, starting or
  // stopping voice mode counts as an Escape-stack change for surfaces that
  // watch it.
  useOverlayEscape(active, () => client?.stop(), undefined, {
    layer: 'page',
  });
  if (client === null) return null;
  return {
    client,
    composer,
    active,
    snapshot,
    failure: snapshot.failureKey === composer.key ? snapshot.failure : null,
  };
}

/**
 * The voice mode button beside the dictation microphone, for one composer:
 * starts voice mode there, or ends it.
 */
export function ComposerVoiceModeButton({
  voiceMode,
  disabled = false,
  primary = false,
  tapTarget,
}: {
  readonly voiceMode: ComposerVoiceMode;
  readonly disabled?: boolean;
  /** Takes Send's place and look while the draft is empty. */
  readonly primary?: boolean;
  readonly tapTarget?: ComposerSendButtonTapTarget;
}): JSX.Element {
  const { client, composer, active, failure } = voiceMode;
  return (
    <VoiceModeButton
      active={active}
      failure={failure}
      disabled={disabled}
      primary={primary}
      {...(tapTarget ? { tapTarget } : {})}
      onToggle={() => {
        if (active) client.stop();
        else client.start(composer);
      }}
    />
  );
}

/** The composer's row while voice mode runs in it. */
export function ComposerVoiceModeRow({
  voiceMode,
}: {
  readonly voiceMode: ComposerVoiceMode;
}): JSX.Element {
  const { client, snapshot } = voiceMode;
  const readLevel = useCallback(() => client.level(), [client]);
  return (
    <VoiceModeComposerRow
      phase={snapshot.phase === 'idle' ? 'listening' : snapshot.phase}
      percent={snapshot.percent}
      liveText={snapshot.liveText}
      readLevel={readLevel}
      onMutedChange={(muted) => client.setMuted(muted)}
      onStop={() => client.stop()}
    />
  );
}
