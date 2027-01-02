'use client';

import { useEffect, useRef, type JSX } from 'react';
import type {
  GitHubCloudConnectionDto,
  GitHubCloudTargetDto,
} from '@canopy/protocol/settings/account-github';
import { useSettingsBrand } from '../host';
import type { GitHubCloudConnectionController } from './use-github-cloud-connection';
import {
  classifySelection,
  isGitHubCloudReady,
  type GitHubCloudSelectedAccount,
  type GitHubCloudSelection,
} from './github-cloud-readiness';
import {
  asksToReconnect,
  CheckAgainAction,
  ConnectAction,
  ConnectionLoadingView,
  describeStatus,
  ErrorView,
  isBlockedOnGitHub,
  NoticeView,
  StatusView,
  TargetList,
  useSettleFocus,
  type PrimaryAction,
  type SettleFocus,
  type StatusLine,
} from './github-cloud-view-parts';

type StepAction = 'connect' | 'install' | 'check';

interface StepPlan {
  readonly actions: readonly StepAction[];
  readonly primary: PrimaryAction;
}

function installIsTheFix(
  connection: GitHubCloudConnectionDto,
  selection: GitHubCloudSelection,
): boolean {
  if (selection.status !== 'unselected') {
    return selection.status === 'unavailable';
  }
  return connection.state === 'NEEDS_INSTALL' && !isBlockedOnGitHub(connection);
}

function planStateStep(
  connection: GitHubCloudConnectionDto,
  selection: GitHubCloudSelection,
  ready: boolean,
): StepPlan {
  switch (connection.state) {
    case 'DISCONNECTED':
    case 'NEEDS_REAUTH':
      return { actions: ['connect'], primary: 'connect' };
    case 'NEEDS_INSTALL':
      return {
        actions: ['install', 'check'],
        primary: installIsTheFix(connection, selection) ? 'install' : 'check',
      };
    case 'ACTIVE':
      if (ready) return { actions: [], primary: null };
      return installIsTheFix(connection, selection)
        ? { actions: ['install', 'check'], primary: 'install' }
        : { actions: ['check'], primary: 'check' };
  }
}

function planStep(
  connection: GitHubCloudConnectionDto,
  selection: GitHubCloudSelection,
  ready: boolean,
  reconnect: boolean,
): StepPlan {
  const plan = planStateStep(connection, selection, ready);
  if (!reconnect || plan.actions.includes('connect')) return plan;
  return { actions: ['connect', ...plan.actions], primary: 'connect' };
}

function selectedTargetStatus(
  selection: GitHubCloudSelection,
  brandName: string,
): StatusLine | null {
  switch (selection.status) {
    case 'unavailable':
      return {
        title: 'GitHub app needed',
        detail: `Install the ${brandName} GitHub app on the account or organization you selected, then check again.`,
      };
    case 'pending':
      return {
        title: 'Finishing setup',
        detail:
          'GitHub is connected. Cloud projects can use the account you selected once setup finishes. Check again in a moment.',
      };
    case 'blocked':
      return {
        title: 'GitHub app needs attention',
        detail:
          "The app is installed on the account you selected but can't be used yet. Follow the steps under it on GitHub, then check again.",
      };
    case 'unselected':
    case 'active':
      return null;
  }
}

function describeStepStatus(
  controller: GitHubCloudConnectionController,
  brandName: string,
  selection: GitHubCloudSelection,
  ready: boolean,
): StatusLine | null {
  const { connection } = controller;
  const shared = describeStatus(controller, brandName, 'cloud-project');
  if (connection === null || shared === null || shared.progress) return shared;
  const installable =
    connection.state === 'ACTIVE' || connection.state === 'NEEDS_INSTALL';
  if (!installable) return shared;
  const selected = selectedTargetStatus(selection, brandName);
  if (selected !== null) return selected;
  if (connection.state === 'NEEDS_INSTALL' || !connection.readyForProjects) {
    return shared;
  }
  if (ready) return { title: 'GitHub connected' };
  if (controller.stale && controller.error !== null) return null;
  return {
    title: 'Not confirmed',
    detail: 'Check again to confirm that GitHub is still connected.',
  };
}

function reasonTargets(
  connection: GitHubCloudConnectionDto,
  selection: GitHubCloudSelection,
): readonly GitHubCloudTargetDto[] {
  if (connection.state !== 'ACTIVE' && connection.state !== 'NEEDS_INSTALL') {
    return [];
  }
  if (selection.status === 'unselected') {
    return connection.readyForProjects ? [] : connection.targets;
  }
  if (selection.status === 'active' || selection.target === null) return [];
  return [selection.target];
}

function useReadyNotification(ready: boolean, onReady: () => void): void {
  const latest = useRef(onReady);
  const notified = useRef(false);
  useEffect(() => {
    latest.current = onReady;
  });
  useEffect(() => {
    if (!ready) {
      notified.current = false;
      return;
    }
    if (notified.current) return;
    notified.current = true;
    latest.current();
  }, [ready]);
}

interface StepActionsProps {
  readonly controller: GitHubCloudConnectionController;
  readonly connection: GitHubCloudConnectionDto;
  readonly plan: StepPlan;
  readonly press: SettleFocus;
}

function StepActions({
  controller,
  connection,
  plan,
  press,
}: StepActionsProps): JSX.Element | null {
  if (plan.actions.length === 0) return null;
  return (
    <div
      data-testid="github-cloud-actions"
      className="flex flex-wrap items-center gap-2"
    >
      {plan.actions.map((action) => {
        switch (action) {
          case 'connect':
            return (
              <ConnectAction
                key="github-cloud-connect"
                controller={controller}
                press={press}
                testId="github-cloud-connect"
                label={
                  connection.state === 'DISCONNECTED'
                    ? 'Connect GitHub'
                    : 'Reconnect GitHub'
                }
                intent="connect"
                primary={plan.primary === 'connect'}
              />
            );
          case 'install':
            return (
              <ConnectAction
                key="github-cloud-install"
                controller={controller}
                press={press}
                testId="github-cloud-install"
                label="Install GitHub app"
                intent="install"
                primary={plan.primary === 'install'}
              />
            );
          case 'check':
            return (
              <CheckAgainAction
                key="github-cloud-check-again"
                controller={controller}
                press={press}
                primary={plan.primary === 'check'}
              />
            );
        }
      })}
    </div>
  );
}

export type GitHubCloudConnectStepProps = {
  readonly controller: GitHubCloudConnectionController;
  readonly onReady: () => void;
} & GitHubCloudSelectedAccount;

export function GitHubCloudConnectStep(
  props: GitHubCloudConnectStepProps,
): JSX.Element {
  const { controller, onReady } = props;
  const brand = useSettingsBrand();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const ready = isGitHubCloudReady(controller, props);
  useReadyNotification(ready, onReady);
  const press = useSettleFocus(controller, rootRef);

  const { connection, error } = controller;
  const selection = classifySelection(connection?.targets ?? [], props);
  const status = describeStepStatus(
    controller,
    brand.displayName,
    selection,
    ready,
  );
  const targets =
    connection === null ? [] : reasonTargets(connection, selection);

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label="GitHub connection"
      tabIndex={-1}
      data-testid="github-cloud-connect-step"
      className="flex flex-col gap-3"
    >
      <ConnectionLoadingView controller={controller} />
      {status !== null || controller.loading ? (
        <StatusView status={status} />
      ) : null}
      <NoticeView controller={controller} press={press} />
      {error ? (
        <ErrorView controller={controller} error={error} press={press} />
      ) : null}
      {targets.length > 0 ? <TargetList targets={targets} /> : null}
      {connection ? (
        <StepActions
          controller={controller}
          connection={connection}
          plan={planStep(
            connection,
            selection,
            ready,
            asksToReconnect(controller),
          )}
          press={press}
        />
      ) : null}
    </div>
  );
}
