'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { ErrorBanner, Notice } from '@canopy/ui-shared/components';
import type {
  WorkflowWebhookBindingView,
  WorkflowWebhookRecentRun,
} from '@canopy/protocol/settings/account-workflow-webhooks';
import { useSettingsPrivacy, useSettingsSearchParams } from '../host';
import { MESSAGING_THIS_COMPUTER_OPTION_LABEL } from '../messaging/messaging-apps-copy';
import { useMessagingThisComputer } from '../messaging/messaging-apps-host';
import {
  useWorkflowWebhooks,
  type WorkflowWebhooksController,
} from './use-workflow-webhooks';
import {
  WorkflowWebhookDialog,
  type WorkflowWebhookDialogTarget,
} from './WorkflowWebhookDialog';
import {
  WebhookAddButton,
  WebhookItemRow,
  WebhookItems,
  WebhookTypeRow,
} from './webhook-rows';
import {
  NEEDS_REVIEW_LIST_NOTE,
  WORKFLOW_WEBHOOKS_EMPTY_TEXT,
  WORKFLOW_WEBHOOKS_TEXT,
  WORKFLOW_WEBHOOKS_TITLE,
  WORKFLOW_WEBHOOKS_TRIGGER_TEXT,
  bindingStateLabel,
  bindingStateTone,
  offlineListNote,
} from './workflow-webhook-copy';

/** What workflow webhooks contribute to the surface that shows them. */
export interface WorkflowWebhooksPart {
  /** False where workflow webhooks aren't offered to this account. */
  readonly available: boolean;
  readonly loading: boolean;
  readonly rows: ReactNode;
  readonly overlays: ReactNode;
}

export interface WorkflowWebhooksProps {
  readonly userId: string;
  /**
   * The Trigger tab's workflow: only its exact identity's bindings are
   * listed, and Add opens setup with it fixed. Absent in Connections.
   */
  readonly workflow?: { readonly key: string; readonly name: string };
  /** Opens a request's run in Runs, where the host can. */
  readonly onOpenRun?: (run: WorkflowWebhookRecentRun) => void;
  readonly children: (part: WorkflowWebhooksPart) => ReactNode;
}

function bindingMeta(
  binding: WorkflowWebhookBindingView,
  thisDeviceId: string | null,
  inWorkflow: boolean,
): string {
  const here =
    thisDeviceId !== null &&
    binding.computer.deviceId !== undefined &&
    binding.computer.deviceId === thisDeviceId;
  const computer = here
    ? MESSAGING_THIS_COMPUTER_OPTION_LABEL
    : binding.computer.name;
  const parts = inWorkflow
    ? [computer, binding.destination.label]
    : [binding.workflow.name, computer, binding.destination.label];
  return parts.filter((part) => part !== '').join(' · ');
}

/**
 * Workflow webhooks: the type row with Add and one compact row per binding
 * with its state and Manage. Connections lists every binding; a workflow's
 * Trigger tab lists that workflow's on every computer. Both open the one
 * shared dialog through the one shared controller.
 */
export function WorkflowWebhooks({
  userId,
  workflow,
  onOpenRun,
  children,
}: WorkflowWebhooksProps): JSX.Element {
  const controller = useWorkflowWebhooks({
    userId,
    ...(workflow === undefined ? {} : { workflowKey: workflow.key }),
  });
  return (
    <WorkflowWebhooksView
      controller={controller}
      {...(workflow === undefined ? {} : { workflow })}
      {...(onOpenRun === undefined ? {} : { onOpenRun })}
    >
      {children}
    </WorkflowWebhooksView>
  );
}

function WorkflowWebhooksView({
  controller,
  workflow,
  onOpenRun,
  children,
}: {
  readonly controller: WorkflowWebhooksController;
  readonly workflow?: { readonly key: string; readonly name: string };
  readonly onOpenRun?: (run: WorkflowWebhookRecentRun) => void;
  readonly children: (part: WorkflowWebhooksPart) => ReactNode;
}): JSX.Element {
  const privacy = useSettingsPrivacy();
  const thisComputer = useMessagingThisComputer();
  const addRef = useRef<HTMLButtonElement | null>(null);
  const manageReturn = useRef<HTMLElement | null>(null);
  const [target, setTarget] = useState<WorkflowWebhookDialogTarget | null>(
    null,
  );
  const { data } = controller;
  const inWorkflow = workflow !== undefined;
  // A run's app link (`?workflowWebhook=<bindingId>&run=<runId>`) opens that
  // binding's Manage in Connections, under the person's own sign-in.
  const linkedBinding = useSettingsSearchParams().get('workflowWebhook');
  const openedLink = useRef<string | null>(null);
  useEffect(() => {
    if (inWorkflow || linkedBinding === null || data === null) return;
    if (openedLink.current === linkedBinding) return;
    openedLink.current = linkedBinding;
    if (data.bindings.some((each) => each.bindingId === linkedBinding))
      setTarget({ kind: 'manage', bindingId: linkedBinding });
  }, [data, inWorkflow, linkedBinding]);
  const bindings = data?.bindings ?? [];
  const testIdPrefix = inWorkflow
    ? 'trigger-workflow-webhooks'
    : 'workflow-webhooks';

  const overlays =
    target === null ? null : (
      <WorkflowWebhookDialog
        controller={controller}
        target={target}
        returnTo={inWorkflow ? 'workflow' : 'settings'}
        thisDeviceId={thisComputer.deviceId}
        restoreFocusRef={target.kind === 'create' ? addRef : manageReturn}
        {...(onOpenRun === undefined ? {} : { onOpenRun })}
        onClose={() => setTarget(null)}
      />
    );

  if (data !== null && !data.available)
    return (
      <>
        {children({
          available: false,
          loading: false,
          rows: null,
          overlays: null,
        })}
      </>
    );

  const rows = (
    <WebhookTypeRow
      kind="workflow"
      title={WORKFLOW_WEBHOOKS_TITLE}
      description={
        inWorkflow ? WORKFLOW_WEBHOOKS_TRIGGER_TEXT : WORKFLOW_WEBHOOKS_TEXT
      }
      action={
        <WebhookAddButton
          ref={addRef}
          disabled={data === null}
          onClick={() =>
            setTarget(
              workflow === undefined
                ? { kind: 'create' }
                : { kind: 'create', workflow },
            )
          }
          testId={`${testIdPrefix}-add`}
        />
      }
      testIdPrefix={testIdPrefix}
    >
      {data === null && controller.loadError !== null ? (
        <ErrorBanner
          errorSource="workflow-webhook-load"
          className=""
          error={controller.loadError.copy}
          details={controller.loadError.details}
          onRetry={() => controller.refresh()}
        />
      ) : null}
      {bindings.length > 0 ? (
        <WebhookItems testId={`${testIdPrefix}-items`}>
          {bindings.map((binding) => {
            const offline =
              !binding.computer.online && binding.state === 'enabled';
            return (
              <WebhookItemRow
                key={binding.bindingId}
                kind="workflow"
                title={binding.name}
                privateTitle
                meta={bindingMeta(binding, thisComputer.deviceId, inWorkflow)}
                badge={{
                  label: bindingStateLabel(binding.state),
                  tone: bindingStateTone(binding.state),
                }}
                onManage={() => {
                  manageReturn.current =
                    document.activeElement instanceof HTMLElement
                      ? document.activeElement
                      : null;
                  setTarget({ kind: 'manage', bindingId: binding.bindingId });
                }}
                testIdPrefix={`workflow-webhook-binding-${binding.bindingId}`}
                privacy={privacy}
              >
                {binding.state === 'needs_review' ? (
                  <Notice
                    intent="attention"
                    title={bindingStateLabel('needs_review')}
                  >
                    {NEEDS_REVIEW_LIST_NOTE}
                  </Notice>
                ) : offline ? (
                  <Notice intent="neutral" title="Computer offline">
                    {offlineListNote(
                      binding.queue.offline,
                      binding.queue.deadlineMs,
                    )}
                  </Notice>
                ) : null}
              </WebhookItemRow>
            );
          })}
        </WebhookItems>
      ) : inWorkflow && data !== null ? (
        <div className="pl-8">
          <p
            className="text-xs fg-secondary"
            data-testid={`${testIdPrefix}-empty`}
          >
            {WORKFLOW_WEBHOOKS_EMPTY_TEXT}
          </p>
        </div>
      ) : null}
    </WebhookTypeRow>
  );
  return (
    <>
      {children({
        available: true,
        loading: data === null && controller.loadError === null,
        rows,
        overlays,
      })}
    </>
  );
}
