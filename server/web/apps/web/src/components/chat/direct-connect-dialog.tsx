'use client';

import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { DialogModal } from '@canopy/ui-shared/components';
import {
  RemoteControlPairing,
  type RemoteControlComputerChoice,
  type RemoteControlPairingAction,
  type RemoteControlPairingStep,
} from '@canopy/ui-app/remote-control';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { useBrandOptional } from '@/components/brand-provider';
import type { DirectControlClient } from '@/lib/remote-control-direct/client';
import type { DirectState } from '@/lib/remote-control-direct/protocol';
import type { DirectSelection } from '@/lib/remote-control-direct/remote-control-mode';
import {
  clearRemoteControlPairingCode,
  peekRemoteControlPairingHandoff,
} from '@/lib/remote-control-direct/pairing-handoff-stash';
import { directFailureCodeOf } from '@/lib/remote-control-direct/direct-failure-code';
import { firstFilesOnlyWorktree } from './use-direct-remote-control';

export interface DirectPairingPort {
  readonly stashAccountId: string;
  readonly client: DirectControlClient | null;
  readonly state: DirectState | null;
  readonly onSelect: (selection: DirectSelection) => void;
  readonly onHostUnsupported: (deviceId: string) => void;
}

type Phase =
  | { readonly kind: 'checking' }
  | { readonly kind: 'list' }
  | {
      readonly kind: 'link';
      readonly deviceId: string;
      readonly secret: string;
    }
  | {
      readonly kind: 'code';
      readonly computer: RemoteControlComputerChoice;
      readonly sas: string | null;
    }
  | {
      readonly kind: 'connected';
      readonly deviceId: string;
      readonly name: string;
    }
  | { readonly kind: 'link-expired' }
  | { readonly kind: 'failed'; readonly message: string };

const TEST_ID_PREFIX = 'chat-connect-direct';

const CONNECTED_MESSAGES = {
  unknown:
    'This browser is paired. You can remove it anytime on that computer.',
  filesOnly:
    "This browser is paired. Open that computer's project files here. You can remove this browser anytime on that computer.",
  noProjects:
    'This browser is paired, but that computer shares no projects yet. You can remove this browser anytime on that computer.',
  noFiles:
    'This browser is paired, but that computer has no files to open yet. You can remove this browser anytime on that computer.',
  control:
    "This browser can control it now. You can remove it anytime from that computer's settings.",
};

function pairedAccess(
  state: DirectState | null,
  deviceId: string,
): keyof typeof CONNECTED_MESSAGES {
  const computer = state?.computers.find((each) => each.deviceId === deviceId);
  if (computer?.session !== 'open') return 'unknown';
  if (computer.filesOnly === undefined) return 'control';
  if (computer.filesOnly.projects.length === 0) return 'noProjects';
  return firstFilesOnlyWorktree(computer.filesOnly) === null
    ? 'noFiles'
    : 'filesOnly';
}

function pairingFailureMessage(code: string | null): string {
  switch (code) {
    case 'pairing_denied':
      return 'That computer did not allow pairing.';
    case 'pairing_expired':
      return 'The pairing request expired.';
    case 'offline':
      return 'That computer is offline.';
    case 'host_unsupported':
      return "That computer's app is too old to connect from the web. Update it, then try again.";
    case 'too_many_devices':
      return 'This account has too many devices connected.';
    default:
      return 'Pairing did not finish.';
  }
}

export interface DirectConnectDialogProps {
  readonly direct: DirectPairingPort;
  readonly onClose: () => void;
  readonly selectedDeviceId?: string | undefined;
  readonly onOpenFiles?: (() => void) | undefined;
}

export function DirectConnectDialog({
  direct,
  onClose,
  selectedDeviceId,
  onOpenFiles,
}: DirectConnectDialogProps): JSX.Element {
  const brand = useBrandOptional();
  const productName = brand?.displayName ?? 'the app';
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
  const mountedRef = useRef(false);
  const stashReadRef = useRef(false);
  const linkStartedRef = useRef(false);
  const { client, state, stashAccountId } = direct;
  const onSelectRef = useRef(direct.onSelect);
  const onHostUnsupportedRef = useRef(direct.onHostUnsupported);
  useEffect(() => {
    onSelectRef.current = direct.onSelect;
    onHostUnsupportedRef.current = direct.onHostUnsupported;
  }, [direct.onSelect, direct.onHostUnsupported]);

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (stashReadRef.current) return;
    stashReadRef.current = true;
    const handoff = peekRemoteControlPairingHandoff(stashAccountId);
    if (handoff !== null) {
      clearRemoteControlPairingCode();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- syncs from browser-only storage after hydration
      setPhase({
        kind: 'link',
        deviceId: handoff.link.deviceId,
        secret: handoff.link.secret,
      });
      return;
    }
    setPhase({ kind: 'list' });
  }, [stashAccountId]);

  const relayUp = state?.connection === 'connected';
  useEffect(() => {
    if (
      phase.kind !== 'link' ||
      client === null ||
      !relayUp ||
      linkStartedRef.current
    )
      return;
    linkStartedRef.current = true;
    const { deviceId, secret } = phase;
    void client
      .pair({ kind: 'link', deviceId, secret }, () => undefined)
      .then(() => {
        const name =
          client
            .getState()
            ?.computers.find((each) => each.deviceId === deviceId)?.name ?? '';
        onSelectRef.current({ deviceId, name });
        if (mountedRef.current) setPhase({ kind: 'connected', deviceId, name });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        const code = directFailureCodeOf(error);
        if (code === 'host_unsupported') onHostUnsupportedRef.current(deviceId);
        setPhase(
          code === 'pairing_expired' || code === 'pairing_denied'
            ? { kind: 'link-expired' }
            : { kind: 'failed', message: pairingFailureMessage(code) },
        );
      });
  }, [phase, client, relayUp]);

  const connect = useCallback(
    (computer: RemoteControlComputerChoice): void => {
      if (client === null) return;
      const known = state?.computers.find(
        (each) => each.deviceId === computer.deviceId,
      );
      if (known?.paired === 'paired') {
        onSelectRef.current({
          deviceId: computer.deviceId,
          name: computer.name,
        });
        onClose();
        return;
      }
      setPhase({ kind: 'code', computer, sas: null });
      void client
        .pair({ kind: 'code', deviceId: computer.deviceId }, (sas) => {
          if (!mountedRef.current) return;
          setPhase((current) =>
            current.kind === 'code' &&
            current.computer.deviceId === computer.deviceId
              ? { ...current, sas }
              : current,
          );
        })
        .then(() => {
          onSelectRef.current({
            deviceId: computer.deviceId,
            name: computer.name,
          });
          if (mountedRef.current)
            setPhase({
              kind: 'connected',
              deviceId: computer.deviceId,
              name: computer.name,
            });
        })
        .catch((error: unknown) => {
          if (!mountedRef.current) return;
          const code = directFailureCodeOf(error);
          if (code === 'host_unsupported')
            onHostUnsupportedRef.current(computer.deviceId);
          setPhase({ kind: 'failed', message: pairingFailureMessage(code) });
        });
    },
    [client, state, onClose],
  );

  const chooseComputer: RemoteControlPairingAction = {
    label: 'Choose a computer',
    onSelect: () => setPhase({ kind: 'list' }),
    primary: true,
    testId: `${TEST_ID_PREFIX}-choose`,
  };

  let title: string = REMOTE_CONTROL_LABEL;
  let step: RemoteControlPairingStep;
  let actions: readonly RemoteControlPairingAction[] = [];
  switch (phase.kind) {
    case 'checking':
      step = {
        kind: 'progress',
        message: 'Checking for a scanned code…',
        testId: `${TEST_ID_PREFIX}-checking`,
      };
      break;
    case 'list': {
      title = 'Connect a computer';
      const relay = state?.connection;
      step = {
        kind: 'computers',
        description: `Computers on your account with ${REMOTE_CONTROL_LABEL} turned on.`,
        computers: (state?.computers ?? []).map((computer) => ({
          deviceId: computer.deviceId,
          name: computer.name,
          online: computer.online,
        })),
        searching:
          client === null ||
          relay === undefined ||
          relay === 'connecting' ||
          relay === 'reconnecting',
        hint: `Don't see your computer? Open ${productName} on it, choose ${REMOTE_CONTROL_LABEL} in the account menu, then Enable.`,
        connectLabel: 'Connect',
        disabled: client === null,
        onConnect: connect,
      };
      break;
    }
    case 'link':
      title = 'Connect a computer';
      step = {
        kind: 'progress',
        message: 'Connecting to your computer…',
        testId: `${TEST_ID_PREFIX}-link`,
      };
      break;
    case 'code':
      title = 'Check the code';
      step = {
        kind: 'compare',
        instruction: `Make sure ${phase.computer.name} shows this code, then choose Allow on that computer.`,
        code: phase.sas,
        waiting: 'Waiting for approval…',
        testId: `${TEST_ID_PREFIX}-compare`,
      };
      break;
    case 'connected': {
      const access = pairedAccess(state, phase.deviceId);
      const openFiles =
        access === 'filesOnly' && selectedDeviceId === phase.deviceId
          ? onOpenFiles
          : undefined;
      title = phase.name ? `Connected to ${phase.name}` : 'Connected';
      step = {
        kind: 'outcome',
        message: CONNECTED_MESSAGES[access],
        testId: `${TEST_ID_PREFIX}-connected`,
      };
      actions = [
        {
          label: 'Done',
          onSelect: onClose,
          primary: openFiles === undefined,
          testId: `${TEST_ID_PREFIX}-done`,
        },
        ...(openFiles === undefined
          ? []
          : [
              {
                label: 'Open files',
                onSelect: (): void => {
                  onClose();
                  openFiles();
                },
                primary: true,
                testId: `${TEST_ID_PREFIX}-open-files`,
              },
            ]),
      ];
      break;
    }
    case 'link-expired':
      title = 'This pairing link has expired';
      step = {
        kind: 'outcome',
        message: `Open ${REMOTE_CONTROL_LABEL} on the computer for a new QR code, or pick the computer from your list.`,
        testId: `${TEST_ID_PREFIX}-link-expired`,
      };
      actions = [chooseComputer];
      break;
    case 'failed':
      step = {
        kind: 'failed',
        message: phase.message,
        testId: `${TEST_ID_PREFIX}-failed`,
      };
      actions = [chooseComputer];
      break;
  }

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={title}
      maxWidth="md"
      dataTestId="chat-connect-device-dialog"
    >
      <div className="px-6 pb-6 pt-4">
        <RemoteControlPairing
          presentation="inline"
          step={step}
          actions={actions}
          testIdPrefix={TEST_ID_PREFIX}
        />
      </div>
    </DialogModal>
  );
}
