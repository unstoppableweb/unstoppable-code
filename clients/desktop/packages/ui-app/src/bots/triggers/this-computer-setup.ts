'use client';

/**
 * Set up this computer from the Triggers tab (CAN-10271), so Linear and a
 * Bot's webhook never stop at "set this computer up elsewhere". The host runs
 * the setup (pairing for agents and Allow incoming); this owns the one
 * state machine every tab shares: idle, confirming, running, failed. Setup
 * runs only from a confirm, or from Try again after a confirmed run failed.
 * One run at a time; an answer after unmount changes nothing.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  messagingThisComputerSetupFailedText,
  type MessagingThisComputerSetupRefusal,
} from '../../settings/messaging/this-computer-setup';

/** The sources whose tab can set this computer up. */
export type ThisComputerSetupSource = 'linear' | 'webhook' | 'telegram';

export type ThisComputerSetupRunResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: MessagingThisComputerSetupRefusal };

/** What a host gives the Triggers tab to set this computer up. */
export interface BotThisComputerSetupHost {
  /** The app's name, in the confirm and failure lines. */
  readonly appName: string;
  /**
   * Turning Allow incoming on also lets the computers that control this one
   * install its updates (that switch is on here), so the confirm says so.
   */
  readonly allowsUpdates: boolean;
  /**
   * Sets this computer up for Bot triggers and resolves once the host's own
   * state shows it (so the next step reads it). Never rejects for a refusal.
   */
  readonly run: () => Promise<ThisComputerSetupRunResult>;
}

export type ThisComputerSetupPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'confirming'; readonly source: ThisComputerSetupSource }
  | { readonly kind: 'running'; readonly source: ThisComputerSetupSource }
  | {
      readonly kind: 'failed';
      readonly source: ThisComputerSetupSource;
      readonly reason: MessagingThisComputerSetupRefusal;
    };

export interface ThisComputerSetup {
  readonly phase: ThisComputerSetupPhase;
  /**
   * A setup finished here since the tab opened: a read taken before it
   * (Linear's computers) no longer says this computer isn't set up.
   */
  readonly succeeded: boolean;
  /** The button: asks first, or runs again after a confirmed run failed. */
  readonly start: (source: ThisComputerSetupSource) => void;
  readonly confirm: () => void;
  readonly cancel: () => void;
}

export function useThisComputerSetup(
  host: BotThisComputerSetupHost | undefined,
  /** The source's next step once this computer is set up. */
  onDone: (source: ThisComputerSetupSource) => void,
): ThisComputerSetup {
  const [phase, setPhase] = useState<ThisComputerSetupPhase>({
    kind: 'idle',
  });
  const [succeeded, setSucceeded] = useState(false);
  const alive = useRef(true);
  const running = useRef(false);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);
  useEffect(() => {
    alive.current = true;
    return (): void => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(
    (source: ThisComputerSetupSource): void => {
      if (host === undefined || running.current) return;
      running.current = true;
      setPhase({ kind: 'running', source });
      void host
        .run()
        .catch(
          (): ThisComputerSetupRunResult => ({ ok: false, reason: 'failed' }),
        )
        .then((result) => {
          running.current = false;
          if (!alive.current) return;
          if (!result.ok) {
            setPhase({ kind: 'failed', source, reason: result.reason });
            return;
          }
          setPhase({ kind: 'idle' });
          setSucceeded(true);
          done.current(source);
        });
    },
    [host],
  );

  const start = useCallback(
    (source: ThisComputerSetupSource): void => {
      if (running.current) return;
      if (phase.kind === 'failed' && phase.source === source) run(source);
      else setPhase({ kind: 'confirming', source });
    },
    [phase, run],
  );

  const confirm = useCallback((): void => {
    if (phase.kind === 'confirming') run(phase.source);
  }, [phase, run]);

  const cancel = useCallback((): void => {
    if (phase.kind === 'confirming') setPhase({ kind: 'idle' });
  }, [phase]);

  return { phase, succeeded, start, confirm, cancel };
}

/**
 * Why setting this computer up didn't finish. Fixed lines per reason; the
 * three that name a channel in Messaging apps name Bot triggers here, and
 * the rest are Messaging apps' own (none of them names the channel).
 */
export function thisComputerSetupFailedText(
  reason: MessagingThisComputerSetupRefusal,
  appName: string,
): string {
  switch (reason) {
    case 'not_enabled':
      return 'Bot triggers aren’t available for your account yet.';
    case 'signed_out':
      return `Log in to ${appName} to set up this computer.`;
    case 'host_unsupported':
      return `Update ${appName} to set up this computer.`;
    default:
      return messagingThisComputerSetupFailedText(reason, 'webhook', appName);
  }
}
