'use client';

import { useEffect, useRef, useState } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessCopilotStatus } from '@canopy/protocol/remote-control/harness-setup';
import {
  useCopilotServiceRepair,
  type CopilotServiceRepairState,
} from './copilot-service-repair';
import { useHarnessSetupHost, type HarnessSetupFailure } from './host';

const ACTION_FAILED: Readonly<Record<CopilotConnectionAction, string>> = {
  connect: "Couldn't connect Copilot.",
  disconnect: "Couldn't disconnect Copilot.",
  changeAccount: "Couldn't change the Copilot account.",
};

export type CopilotConnectionAction =
  | 'connect'
  | 'disconnect'
  | 'changeAccount';

export interface CopilotConnectionState {
  readonly status: HarnessCopilotStatus | undefined;
  readonly connected: boolean;
  readonly busy: boolean;
  readonly failure: HarnessSetupFailure | null;
  readonly repair: CopilotServiceRepairState;
  readonly act: (kind: CopilotConnectionAction) => Promise<void>;
  readonly resumeConnect: () => Promise<void>;
  readonly cancel: () => void;
  readonly dismissFailure: () => void;
  readonly recheck: () => void;
}

export function useCopilotConnection(
  client: HarnessSetupClient['copilot'],
  options: { readonly hostStatus?: HarnessCopilotStatus } = {},
): CopilotConnectionState {
  const { hostStatus } = options;
  const host = useHarnessSetupHost();
  const hostRef = useRef(host);
  hostRef.current = host;
  const [status, setStatus] = useState<HarnessCopilotStatus | undefined>(
    hostStatus,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<HarnessSetupFailure | null>(null);
  const [failedAction, setFailedAction] =
    useState<CopilotConnectionAction | null>(null);
  const [checkRound, setCheckRound] = useState(0);
  const mounted = useRef(true);
  const operation = useRef(false);
  const cancelRequested = useRef(false);
  const checkFailure = useRef<HarnessSetupFailure | null>(null);
  useEffect(() => {
    mounted.current = true;
    const off = client.onProgress((value) => {
      if (mounted.current) setStatus(value);
    });
    return (): void => {
      mounted.current = false;
      off();
      if (operation.current) {
        cancelRequested.current = true;
        void client.cancel().catch((reason: unknown) => {
          hostRef.current.reportError(reason);
        });
      }
    };
  }, [client]);
  useEffect(() => {
    if (hostStatus !== undefined && operation.current) return undefined;
    let current = true;
    const failCheck = (shown: HarnessSetupFailure): void => {
      checkFailure.current = shown;
      setFailedAction(null);
      setFailure(shown);
    };
    const passCheck = (): void => {
      const ended = checkFailure.current;
      checkFailure.current = null;
      if (ended) setFailure((now) => (now === ended ? null : now));
    };
    const read =
      hostStatus === undefined || checkRound > 0
        ? client.status()
        : Promise.resolve(hostStatus);
    void read
      .then(async (value) => {
        if (!current || !mounted.current) return;
        if (operation.current) {
          setStatus((now) => now ?? value);
          return;
        }
        setStatus(value);
        if (!(value.enabled && value.installed)) {
          passCheck();
          return;
        }
        const account = await client.account();
        if (!current || !mounted.current || operation.current) return;
        if (
          !account ||
          account.host !== value.account?.host ||
          account.login !== value.account?.login
        ) {
          setStatus({
            ...value,
            enabled: false,
            account: null,
            phase: 'idle',
          });
          failCheck({
            error:
              'Copilot login changed. Reconnect the account you want to use.',
          });
        } else {
          passCheck();
        }
      })
      .catch((reason: unknown) => {
        const shown = hostRef.current.failure(
          reason,
          "Couldn't check Copilot setup. Reopen this page to check again.",
          'fallback',
        );
        if (shown && current && mounted.current && !operation.current)
          failCheck(shown);
      });
    return (): void => {
      current = false;
    };
  }, [client, hostStatus, checkRound]);

  const perform = async (
    kind: CopilotConnectionAction,
    keepConnection: boolean,
  ): Promise<void> => {
    if (operation.current) return;
    operation.current = true;
    cancelRequested.current = false;
    setBusy(true);
    setFailure(null);
    try {
      const existing = keepConnection ? await client.status() : undefined;
      if (cancelRequested.current) return;
      const kept = existing?.enabled === true && existing.installed;
      if (!kept) await client[kind]();
      const next = kept ? existing : await client.status();
      await hostRef.current.afterConnectionChange?.();
      if (mounted.current) setStatus(next);
    } catch (reason) {
      const shown = hostRef.current.failure(
        reason,
        ACTION_FAILED[kind],
        'host-leads',
      );
      if (shown && mounted.current && !cancelRequested.current) {
        setFailedAction(kind);
        setFailure(shown);
      }
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };
  const cancel = (): void => {
    cancelRequested.current = true;
    void client.cancel().catch((reason: unknown) => {
      const shown = hostRef.current.failure(
        reason,
        "Couldn't stop Copilot setup.",
        'fallback',
      );
      if (shown && mounted.current) {
        setFailedAction(null);
        setFailure(shown);
      }
    });
  };
  const act = (kind: CopilotConnectionAction): Promise<void> =>
    perform(kind, false);
  const recheck = (): void => {
    setFailure(null);
    setCheckRound((round) => round + 1);
  };
  const signsIn =
    failedAction === 'connect' || failedAction === 'changeAccount';
  const repair = useCopilotServiceRepair({
    repairs: client.repairs,
    refusal: failure,
    signsIn,
    appName: host.appName,
    cliName: host.cliName,
    reportError: (cause): void => host.reportError(cause),
    onRepaired: (): void => {
      if (signsIn && mounted.current) {
        void perform(failedAction, failedAction === 'connect');
        return;
      }
      recheck();
      void host.afterConnectionChange?.().catch((cause: unknown) => {
        host.reportError(cause);
      });
    },
  });
  return {
    status,
    connected: status?.enabled === true && status.installed,
    busy,
    failure:
      failure === null || repair.message === undefined
        ? failure
        : { ...failure, error: repair.message },
    repair,
    act,
    resumeConnect: (): Promise<void> => perform('connect', true),
    cancel,
    dismissFailure: (): void => setFailure(null),
    recheck,
  };
}
