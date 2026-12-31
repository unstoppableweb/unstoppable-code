import type { JSX } from 'react';
import {
  ConfirmDialog,
  type ConfirmDialogErrorProps,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface CloudRunCheckoutState {
  readonly branch: string;
  readonly published: boolean;
  readonly unpushedCommits: number;
  readonly uncommittedChanges: boolean;
}

export const CLOUD_RUN_CHECKOUT_DIALOG_TEST_IDS = {
  dialog: 'cloud-run-checkout-dialog',
  confirm: 'cloud-run-checkout-confirm',
  cancel: 'cloud-run-checkout-cancel',
} as const;

export function cloudRunCheckoutNeedsPush(
  state: CloudRunCheckoutState,
): boolean {
  return !state.published || state.unpushedCommits > 0;
}

export function cloudRunCheckoutMessage(state: CloudRunCheckoutState): string {
  const commits =
    state.unpushedCommits === 1
      ? '1 commit'
      : `${state.unpushedCommits} commits`;
  const unpushed = !state.published
    ? "This branch isn't on GitHub yet."
    : state.unpushedCommits > 0
      ? `This branch has ${commits} that GitHub doesn't.`
      : null;
  const uncommitted = state.uncommittedChanges
    ? "Uncommitted changes stay on this computer and aren't part of the run."
    : null;
  return [
    'The cloud runs only what this branch has on GitHub.',
    unpushed,
    cloudRunCheckoutNeedsPush(state)
      ? 'Pushing sends the branch, then the run starts.'
      : null,
    uncommitted,
  ]
    .filter((sentence) => sentence !== null)
    .join(' ');
}

interface CloudRunCheckoutDialogBaseProps {
  readonly state: CloudRunCheckoutState;
  readonly busy?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export type CloudRunCheckoutDialogProps = CloudRunCheckoutDialogBaseProps &
  ConfirmDialogErrorProps;

export function CloudRunCheckoutDialog({
  state,
  busy = false,
  onConfirm,
  onCancel,
  ...errorProps
}: CloudRunCheckoutDialogProps): JSX.Element {
  const push = cloudRunCheckoutNeedsPush(state);
  const branch = <span className={REPLAY_MASK_CLASS}>{state.branch}</span>;
  return (
    <ConfirmDialog
      title={
        push ? (
          <span>Push “{branch}” and run in the cloud?</span>
        ) : (
          <span>Run “{branch}” in the cloud without uncommitted changes?</span>
        )
      }
      message={cloudRunCheckoutMessage(state)}
      confirmLabel={push ? 'Push and run' : 'Run in cloud'}
      busyLabel={push ? 'Pushing…' : 'Starting…'}
      busy={busy}
      {...errorProps}
      onConfirm={onConfirm}
      onCancel={onCancel}
      dataTestId={CLOUD_RUN_CHECKOUT_DIALOG_TEST_IDS.dialog}
      confirmTestId={CLOUD_RUN_CHECKOUT_DIALOG_TEST_IDS.confirm}
      cancelTestId={CLOUD_RUN_CHECKOUT_DIALOG_TEST_IDS.cancel}
    />
  );
}
