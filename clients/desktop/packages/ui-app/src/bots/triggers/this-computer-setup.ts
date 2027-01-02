'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  messagingThisComputerSetupFailedText,
  type MessagingThisComputerSetupRefusal,
} from '../../settings/messaging/this-computer-setup';

export type ThisComputerSetupSource = 'linear' | 'webhook' | 'telegram';

export type ThisComputerSetupRunResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: MessagingThisComputerSetupRefusal };

export interface BotThisComputerSetupHost {
  readonly appName: string;
  readonly allowsUpdates: boolean;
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
  readonly succeeded: boolean;
  readonly start: (source: ThisComputerSetupSource) => void;
  readonly confirm: () => void;
  readonly cancel: () => void;
}

export function useThisComputerSetup(
  host: BotThisComputerSetupHost | undefined,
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
        .catch((): ThisComputerSetupRunResult => ({
          ok: false,
          reason: 'failed',
        }))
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
