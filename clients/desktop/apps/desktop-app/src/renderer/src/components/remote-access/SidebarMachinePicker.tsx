import { sidebarFailureMeta } from '@/lib/sidebar-failure-toast';
import { type JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  RemoteControlComputerPicker,
  RemoteControlComputersMenuItem,
  remoteHostStatus,
  type RemoteControlComputerMenuItemsProps,
  type RemoteHostStatus,
} from '@canopy/ui-app/remote-control';
import { THIS_COMPUTER_LABEL, describeError } from './remote-access-copy';

export interface SidebarMachinePickerProps {
  readonly menuInstantInteractions?: boolean;
}

function useComputerMenu(): {
  readonly shownId: string | null;
  readonly menu: Omit<
    RemoteControlComputerMenuItemsProps,
    'onClose' | 'testIdPrefix' | 'dividerBeforeAdd' | 'checked'
  >;
} {
  const { context, state, openMachine, openPairDialog } = useRemoteControlStore(
    useShallow((store) => ({
      context: store.context,
      state: store.state,
      openMachine: store.openMachine,
      openPairDialog: store.openPairDialog,
    })),
  );
  const shownId = context.mode === 'remote' ? context.deviceId : null;

  const onChoose = (deviceId: string | null): void => {
    const shownHost =
      shownId === null
        ? null
        : (state.hosts.find((host) => host.deviceId === shownId) ?? null);
    const reconnectable =
      shownHost !== null &&
      (shownHost.connection === 'error' || shownHost.connection === 'idle');
    if (deviceId === shownId && !reconnectable) return;
    void openMachine(deviceId).catch((cause: unknown) => {
      useGitHubStore.getState().addToast(
        describeError(cause, "It didn't answer."),
        'error',
        undefined,
        sidebarFailureMeta({
          title: "Couldn't open that computer",
          caught: cause,
          retry: () => onChoose(deviceId),
        }),
      );
    });
  };

  return {
    shownId,
    menu: {
      computers: state.hosts.map((host) => ({
        deviceId: host.deviceId,
        name: host.name,
        status: remoteHostStatus(host),
      })),
      localComputer: {
        name: state.thisDevice?.name ?? THIS_COMPUTER_LABEL,
        label: THIS_COMPUTER_LABEL,
      },
      onChoose,
      onAdd: openPairDialog,
    },
  };
}

export function AccountMenuComputersItem({
  onClose,
}: {
  readonly onClose: () => void;
}): JSX.Element | null {
  const { local, ready } = useRemoteControlStore(
    useShallow((store) => ({
      local: store.context.mode === 'local',
      ready: store.state.available && store.state.signedIn,
    })),
  );
  const { menu } = useComputerMenu();
  if (!local || !ready) return null;
  return (
    <RemoteControlComputersMenuItem
      {...menu}
      onClose={onClose}
      testIdPrefix="sidebar-account-menu-computers"
    />
  );
}

export function SidebarMachinePicker({
  menuInstantInteractions = false,
}: SidebarMachinePickerProps): JSX.Element | null {
  const { context, state } = useRemoteControlStore(
    useShallow((store) => ({
      context: store.context,
      state: store.state,
    })),
  );
  const { shownId, menu } = useComputerMenu();

  if (!state.available || !state.signedIn || context.mode !== 'remote') {
    return null;
  }

  const remote = context;
  const currentHost =
    state.hosts.find((host) => host.deviceId === remote.deviceId) ?? null;
  const currentStatus: RemoteHostStatus = remoteHostStatus(
    currentHost ?? { online: false, connection: 'error' },
  );

  return (
    <RemoteControlComputerPicker
      current={{
        name: currentHost?.name ?? remote.name,
        status: currentStatus,
      }}
      menu={{ ...menu, checked: { deviceId: shownId } }}
      menuInstantInteractions={menuInstantInteractions}
    />
  );
}
