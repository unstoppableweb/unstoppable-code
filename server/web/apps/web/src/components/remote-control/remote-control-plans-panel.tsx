'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  RemoteControlCommandButton,
  RemoteControlPanelEmptyHint,
  RemoteControlPanelShell,
} from './remote-control-panel-shell';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlPlanEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Stack, ListRow, Surface } from '@canopy/ui-shared/components';

const EMPTY_MESSAGE = 'No plans synced.';
const SYNCING_MESSAGE = 'Syncing plans…';

export function listPlansForTarget(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string | undefined,
): RemoteControlPlanEntity[] {
  return state.plans
    .filter(
      (plan) => !worktreeLocalId || plan.worktreeLocalId === worktreeLocalId,
    )
    .filter((plan) => plan.hidden !== true);
}

export function isPlanApprovable(plan: RemoteControlPlanEntity): boolean {
  return plan.approvedAt == null && plan.dismissedAt == null;
}

export function isPlanDismissable(plan: RemoteControlPlanEntity): boolean {
  return plan.dismissedAt == null;
}

/**
 * Build the canonical `portal.plan.get` envelope (frontend plan §6). The
 * panel fires this when the selected plan has no `content` cached so the
 * detail view can render the body. Exported so tests can pin the
 * wire-shape contract without driving a real DOM.
 */
export function buildPlanGetRequest(input: {
  workspaceLocalId: string | undefined;
  worktreeLocalId: string | undefined;
  planId: string;
}): {
  type: 'portal.plan.get';
  target: {
    workspaceLocalId: string | undefined;
    worktreeLocalId: string | undefined;
    planLocalId: string;
  };
  payload: {
    projectId: string | undefined;
    worktreeId: string | undefined;
    planId: string;
  };
} {
  return {
    type: 'portal.plan.get',
    target: {
      workspaceLocalId: input.workspaceLocalId,
      worktreeLocalId: input.worktreeLocalId,
      planLocalId: input.planId,
    },
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      planId: input.planId,
    },
  };
}

export function RemoteControlPlansPanel({
  state,
  target,
  commandsDisabled = false,
  visibleStatus = 'inactive',
  hydrating = false,
  onSendCommand,
}: RemoteControlPanelProps) {
  const worktreeLocalId =
    target?.kind === 'worktree' ? target.worktreeLocalId : undefined;
  const workspaceLocalId =
    target?.kind === 'worktree' ? target.workspaceLocalId : undefined;

  const plans = useMemo(
    () => listPlansForTarget(state, worktreeLocalId),
    [state, worktreeLocalId],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected =
    selectedId != null ? plans.find((p) => p.localId === selectedId) : plans[0];

  // Frontend plan §6: when the user picks a plan whose `content` has not
  // hydrated yet, fire `portal.plan.get` so local Canopy returns the body.
  // The dedupe ref prevents the panel from stampeding repeat fetches while
  // the response is in flight (the server emits a `plan` upsert to replace
  // the row in-place, which clears the entry from `requestedRef`).
  const requestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!onSendCommand || !selected || !worktreeLocalId) return;
    if (selected.content) {
      // Content is present; drop the dedupe entry so a future
      // remove + re-add cycle re-issues the fetch if needed.
      requestedRef.current.delete(selected.localId);
      return;
    }
    if (requestedRef.current.has(selected.localId)) return;
    requestedRef.current.add(selected.localId);
    void onSendCommand(
      buildPlanGetRequest({
        workspaceLocalId,
        worktreeLocalId,
        planId: selected.localId,
      }),
    ).catch(() => {
      // Drop the dedupe entry so the user can retry by re-selecting.
      requestedRef.current.delete(selected.localId);
    });
  }, [onSendCommand, selected, workspaceLocalId, worktreeLocalId]);

  const updatePlan = async (
    plan: RemoteControlPlanEntity,
    updates: Record<string, unknown>,
  ) => {
    if (!onSendCommand) return;
    return onSendCommand({
      type: 'portal.plan.update',
      target: {
        workspaceLocalId,
        worktreeLocalId,
        planLocalId: plan.localId,
      },
      payload: {
        projectId: workspaceLocalId,
        worktreeId: worktreeLocalId,
        planId: plan.localId,
        ...updates,
      },
    });
  };

  return (
    <RemoteControlPanelShell
      title="Plans"
      visibleStatus={visibleStatus}
      commandsDisabled={commandsDisabled}
      testId="remote-control-panel-plans"
    >
      <div className="flex h-full flex-col gap-3 md:flex-row">
        <Surface
          variant="section"
          boundary="wide-right"
          padding="wide-trailing"
          className="md:w-72 shrink-0 overflow-y-auto"
        >
          <div className="grid grid-cols-1 content-start gap-1">
            {plans.length === 0 ? (
              <RemoteControlPanelEmptyHint
                hydrating={hydrating}
                syncingMessage={SYNCING_MESSAGE}
                emptyMessage={EMPTY_MESSAGE}
              />
            ) : (
              <Stack
                as="ul"
                gap="tight"
                data-testid="remote-control-plans-list"
              >
                {plans.map((plan) => {
                  const isSelected = selected?.localId === plan.localId;
                  return (
                    <li key={plan.localId}>
                      <ListRow
                        selected={isSelected}
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => setSelectedId(plan.localId)}
                        data-testid="remote-control-plans-row"
                        description={`${plan.status}${plan.approvedAt ? ' · approved' : ''}${plan.dismissedAt ? ' · dismissed' : ''}`}
                      >
                        {plan.title}
                      </ListRow>
                    </li>
                  );
                })}
              </Stack>
            )}
          </div>
        </Surface>
        <div className="grid grid-cols-1 content-start flex-1 min-w-0 overflow-auto gap-3">
          {selected ? (
            <article
              className="flex flex-col gap-3"
              data-testid="remote-control-plans-detail"
            >
              <header className="flex items-center justify-between gap-2">
                <Heading level={3} variant="title">
                  {selected.title}
                </Heading>
                <div className="flex items-center gap-2">
                  <RemoteControlCommandButton
                    label="Approve"
                    variant="primary"
                    commandsDisabled={
                      commandsDisabled || !isPlanApprovable(selected)
                    }
                    visibleStatus={visibleStatus}
                    testId="remote-control-plans-approve"
                    onClick={() =>
                      updatePlan(selected, {
                        approvedAt: new Date().toISOString(),
                      })
                    }
                  />
                  <RemoteControlCommandButton
                    label="Dismiss"
                    variant="secondary"
                    commandsDisabled={
                      commandsDisabled || !isPlanDismissable(selected)
                    }
                    visibleStatus={visibleStatus}
                    testId="remote-control-plans-dismiss"
                    onClick={() =>
                      updatePlan(selected, {
                        dismissedAt: new Date().toISOString(),
                      })
                    }
                  />
                  <RemoteControlCommandButton
                    label="Delete"
                    variant="secondary"
                    commandsDisabled={commandsDisabled}
                    visibleStatus={visibleStatus}
                    testId="remote-control-plans-delete"
                    onClick={async () => {
                      if (!onSendCommand) return;
                      return onSendCommand({
                        type: 'portal.plan.delete',
                        target: {
                          workspaceLocalId,
                          worktreeLocalId,
                          planLocalId: selected.localId,
                        },
                        payload: {
                          projectId: workspaceLocalId,
                          worktreeId: worktreeLocalId,
                          planId: selected.localId,
                        },
                      });
                    }}
                  />
                </div>
              </header>
              {selected.steps && selected.steps.length > 0 && (
                <ul className="text-xs flex flex-col gap-1">
                  {selected.steps.map((step) => (
                    <li
                      key={step.id}
                      className="flex items-center justify-between gap-2"
                    >
                      <span>{step.label}</span>
                      <span className="text-3xs fg-secondary">
                        {step.status}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {selected.content && (
                <Surface variant="base" corner="16" padding="compact">
                  <CodeBlock
                    variant="bare"
                    size="s"
                    wrap="words"
                    tone="primary"
                    replay="inherit"
                    overflow="visible"
                  >
                    {selected.content}
                  </CodeBlock>
                </Surface>
              )}
            </article>
          ) : (
            <RemoteControlPanelEmptyHint
              hydrating={hydrating}
              syncingMessage={SYNCING_MESSAGE}
              emptyMessage={EMPTY_MESSAGE}
            />
          )}
        </div>
      </div>
    </RemoteControlPanelShell>
  );
}
