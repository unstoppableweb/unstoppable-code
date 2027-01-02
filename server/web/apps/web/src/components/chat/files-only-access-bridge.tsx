import { useEffect, useRef, type JSX } from 'react';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { FILE_COMPUTER_NOT_CONNECTED } from '@canopy/app-core/client';
import { useFileViewerStoreApi } from '@canopy/app-state';
import {
  filesOnlyRootIds,
  isFilesOnlyRootId,
} from '@/lib/canopy-client/files-only-root-id';
import type { FilesOnlyRoots } from './use-direct-files';
import type {
  DirectFailureCode,
  DirectState,
} from '@/lib/remote-control-direct/protocol';
import {
  accountFailureCode,
  type DirectSelection,
} from '@/lib/remote-control-direct/remote-control-mode';

const ACCESS_ENDED =
  'This browser no longer has access to this computer. Pair it again to open this file.';
const ACCOUNT_ENDED = new Map<DirectFailureCode | null, string>([
  ['unauthorized', `Log in again to use ${REMOTE_CONTROL_LABEL}.`],
  [
    'entitlement_denied',
    `${REMOTE_CONTROL_LABEL} isn't available for this account.`,
  ],
  ['feature_disabled', `${REMOTE_CONTROL_LABEL} is unavailable.`],
]);
export const NOT_SELECTED =
  "This file is on a computer that isn't selected. Select that computer to open it.";
const ROOT_GONE = "This file's folder is no longer on this computer.";

export function accessEndedReason(
  state: DirectState | null,
  deviceId: string | undefined,
): string | null {
  const account = ACCOUNT_ENDED.get(state && accountFailureCode(state));
  if (account !== undefined) return account;
  const computer = state?.computers.find((c) => c.deviceId === deviceId);
  const unpaired = computer
    ? computer.paired === 'unpaired'
    : state?.connection === 'connected';
  return unpaired ? ACCESS_ENDED : null;
}

type ReasonFor = (file: RemoteControlFileReadPayload) => string | null;

function isOn(
  deviceId: string | undefined,
  { fileRootLocalId, repoId, worktreeId }: RemoteControlFileReadPayload,
): boolean {
  const rootId = fileRootLocalId ?? repoId;
  return (
    deviceId !== undefined &&
    rootId !== undefined &&
    filesOnlyRootIds(deviceId).toComputer(worktreeId, rootId) !== undefined
  );
}

export function FilesOnlyAccessBridge({
  state,
  selection,
  attached,
  roots,
}: {
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
  readonly attached: boolean;
  readonly roots: FilesOnlyRoots | undefined;
}): JSX.Element {
  const files = useFileViewerStoreApi();
  const deviceId = selection?.deviceId;
  const ended =
    accessEndedReason(state, deviceId) ?? FILE_COMPUTER_NOT_CONNECTED;
  const lastReasonFor = useRef<ReasonFor>(() => null);
  useEffect(() => {
    const reasonFor: ReasonFor = (file) => {
      const rootId = file.fileRootLocalId ?? file.repoId;
      if (!isOn(deviceId, file))
        return isFilesOnlyRootId(rootId) ? NOT_SELECTED : null;
      if (!attached) return ended;
      const listed = roots?.[`${file.projectId}/${file.worktreeId}`];
      return listed?.every(({ localId }) => localId !== rootId)
        ? ROOT_GONE
        : null;
    };
    const hadReason = lastReasonFor.current;
    lastReasonFor.current = reasonFor;
    files
      .getState()
      .withdrawFiles(
        (file) =>
          reasonFor(file) ?? (hadReason(file) === null ? undefined : null),
      );
  }, [files, deviceId, attached, ended, roots]);
  return <></>;
}
