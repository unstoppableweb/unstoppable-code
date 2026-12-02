'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type JSX,
} from 'react';
import type {
  VoiceFeaturesClient,
  VoiceModeComposer,
  VoiceModeSnapshot,
} from '@canopy/app-core/client';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  VoiceModeButton,
  VoiceModeComposerRow,
  useOverlayEscape,
} from '@canopy/ui-shared/components';
import { useVoiceFeatures } from './use-voice-features';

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
  readonly voice: VoiceFeaturesClient;
  readonly composer: VoiceModeComposer;
  /** Voice mode runs in this composer now. */
  readonly active: boolean;
  readonly snapshot: VoiceModeSnapshot;
  /** Why voice mode last ended early here, or null. */
  readonly failure: string | null;
}

/**
 * Voice mode for one composer (CAN-8468), or null where voice features are
 * unavailable or off, the host can't run voice mode, or the composer doesn't
 * offer it (`offered`: false).
 * `target` is the composer's chat, or null on Home. Keeps the composer's
 * session alive while it shows, and ends it on Esc.
 */
export function useComposerVoiceMode(
  target: VoiceChatTarget | null,
  offered = true,
): ComposerVoiceMode | null {
  const features = useVoiceFeatures();
  const voice =
    offered && features?.voiceModeAvailable === true ? features : null;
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
  const subscribe = useCallback(
    (listener: () => void) =>
      voice ? voice.voiceMode.subscribe(listener) : noSubscription(),
    [voice],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    () => voice?.voiceMode.snapshot() ?? IDLE_SNAPSHOT,
    () => IDLE_SNAPSHOT,
  );
  useEffect(
    () => (voice ? voice.voiceMode.attach(composer) : undefined),
    [voice, composer],
  );
  const active = voice !== null && snapshot.key === composer.key;
  // Esc ends voice mode from anywhere in the window. It joins the shared
  // Escape stack on the page layer, below any dialog, sheet or drawer, so
  // those still take Esc first; and Esc-Esc cancelling the chat's turn waits
  // until voice mode has ended. Like any page-level Escape, starting or
  // stopping voice mode counts as an Escape-stack change for surfaces that
  // watch it.
  useOverlayEscape(active, () => voice?.voiceMode.stop(), undefined, {
    layer: 'page',
  });
  if (voice === null) return null;
  return {
    voice,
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
}: {
  readonly voiceMode: ComposerVoiceMode;
  readonly disabled?: boolean;
}): JSX.Element {
  const { voice, composer, active, failure } = voiceMode;
  return (
    <VoiceModeButton
      active={active}
      failure={failure}
      disabled={disabled}
      onToggle={() => {
        if (active) voice.voiceMode.stop();
        else voice.voiceMode.start(composer);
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
  const { voice, snapshot } = voiceMode;
  const readLevel = useCallback(() => voice.voiceMode.level(), [voice]);
  return (
    <VoiceModeComposerRow
      phase={snapshot.phase === 'idle' ? 'listening' : snapshot.phase}
      percent={snapshot.percent}
      liveText={snapshot.liveText}
      readLevel={readLevel}
      onInterrupt={() => voice.voiceMode.interrupt()}
      onMutedChange={(muted) => voice.voiceMode.setMuted(muted)}
      onStop={() => voice.voiceMode.stop()}
    />
  );
}
