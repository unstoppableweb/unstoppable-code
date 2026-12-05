'use client';

import { createAppError } from '@canopy/protocol/app-errors';
import { StatusIllustration } from '@canopy/ui-shared/components';
import { BusyLabel } from '@canopy/ui-shared/primitives/BusyLabel';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { EXTERNAL_AGENTS_LABEL } from '@canopy/ui-app/external-agents/paths';
import { EXTERNAL_AGENT_SERVER_COPY } from '@canopy/ui-app/external-agents/display';
import {
  Stack,
  Button,
  ChoiceList,
  ChoiceField,
  ConfirmDialog,
  ErrorBanner,
  Fieldset,
  Divider,
  Surface,
} from '@canopy/ui-shared/components';
import { Bot, ChevronDown } from '@canopy/ui-shared/icons/AppIcons';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import { canManageOrganizationExternalAgents } from '@canopy/ui-app/settings/organization/settings/external-agents-policy';
import {
  settingsActionErrorCopy,
  settingsFailure,
  settingsLoadErrorCopy,
  type SettingsFailure,
} from '@canopy/ui-app/settings/errors';
import type { OrganizationDetail } from '@/lib/teams/types';
import type { OrganizationAgentConnectionRow } from '@/lib/external-agents/organization-agents-contract';
import {
  getOrganizationExternalAgentPolicy,
  listOrganizationAgentConnections,
  removeOrganizationFromAgentConnection,
  TeamApiError,
  updateOrganizationExternalAgentAccess,
  type OrganizationExternalAgentPolicy,
} from './team-api';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

type ExternalAgentAccess =
  OrganizationExternalAgentPolicy['externalAgentAccess'];

const ACCESS_OPTIONS: readonly {
  value: ExternalAgentAccess;
  label: string;
  description: string;
}[] = [
  {
    value: 'allowed',
    label: 'Allowed',
    description:
      "Members' agents can read and change this organization's data, within each member's own access.",
  },
  {
    value: 'read_only',
    label: 'Read only',
    description:
      "Members' agents can read this organization's data but can't change it.",
  },
  {
    value: 'not_allowed',
    label: 'Not allowed',
    description: "Members' agents can't reach this organization's data.",
  },
];

const CONNECTION_STATUS_LABELS: Record<
  OrganizationAgentConnectionRow['status'],
  string
> = {
  active: 'Active',
  paused: 'Paused',
  revoked: 'Revoked',
  expired: 'Expired',
};

const TOOL_ACCESS_LABELS: Record<
  OrganizationAgentConnectionRow['organizationToolAccess'][number]['access'],
  string
> = {
  read: 'Read',
  write: 'Write',
  destructive: 'Destructive',
};

const INCLUDED_DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

function toolCountLabel(count: number): string {
  return `${count} organization tool${count === 1 ? '' : 's'}`;
}

export { canManageOrganizationExternalAgents };

export function TeamExternalAgentsSection({
  detail,
  externalAgentsEnabled,
}: {
  detail: OrganizationDetail;
  externalAgentsEnabled: boolean;
}): JSX.Element | null {
  if (!canManageOrganizationExternalAgents(detail, externalAgentsEnabled)) {
    return null;
  }

  // Keyed so another organization starts from a fresh load.
  return <ExternalAgentsCard key={detail.id} detail={detail} />;
}

function ExternalAgentsCard({
  detail,
}: {
  detail: OrganizationDetail;
}): JSX.Element {
  const orgId = detail.id;
  const [policyLoading, setPolicyLoading] = useState(true);
  const [savedAccess, setSavedAccess] = useState<ExternalAgentAccess | null>(
    null,
  );
  const [selectedAccess, setSelectedAccess] =
    useState<ExternalAgentAccess | null>(null);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyError, setPolicyError] = useState<SettingsFailure | null>(null);
  const [policyStatus, setPolicyStatus] = useState<string | null>(null);

  const [connections, setConnections] = useState<
    OrganizationAgentConnectionRow[]
  >([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [connectionsError, setConnectionsError] =
    useState<SettingsFailure | null>(null);
  const [removalConflict, setRemovalConflict] = useState<string | null>(null);
  const [expandedConnectionId, setExpandedConnectionId] = useState<
    string | null
  >(null);
  const [pendingRemoval, setPendingRemoval] =
    useState<OrganizationAgentConnectionRow | null>(null);
  const [removalError, setRemovalError] = useState<SettingsFailure | null>(
    null,
  );
  const [removalBusy, setRemovalBusy] = useState(false);
  const restoreFocusToHeading = useRef(false);
  const membersHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let active = true;
    void getOrganizationExternalAgentPolicy(orgId)
      .then((policy) => {
        if (!active) return;
        if (policy === null) {
          setPolicyError({
            copy: "External-agent settings aren't available for this organization.",
          });
          return;
        }
        setSavedAccess(policy.externalAgentAccess);
        setSelectedAccess(policy.externalAgentAccess);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setPolicyError(settingsFailure(error, settingsLoadErrorCopy(error)));
      })
      .finally(() => {
        if (active) setPolicyLoading(false);
      });

    return () => {
      active = false;
    };
  }, [orgId]);

  const loadConnections = useCallback(
    async (
      cursor: string | null | undefined,
      append: boolean,
    ): Promise<void> => {
      setConnectionsLoading(true);
      setConnectionsError(null);
      if (!append) setNextCursor(null);
      try {
        const page = await listOrganizationAgentConnections(
          orgId,
          cursor === undefined ? {} : { cursor },
        );
        setConnections((current) =>
          append ? [...current, ...page.items] : page.items,
        );
        setNextCursor(page.nextCursor);
      } catch (error: unknown) {
        setConnectionsError(
          settingsFailure(error, settingsLoadErrorCopy(error)),
        );
      } finally {
        setConnectionsLoading(false);
      }
    },
    [orgId],
  );

  useEffect(() => {
    let active = true;
    void listOrganizationAgentConnections(orgId, {})
      .then((page) => {
        if (!active) return;
        setConnections(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setConnectionsError(
          settingsFailure(error, settingsLoadErrorCopy(error)),
        );
      })
      .finally(() => {
        if (active) setConnectionsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [orgId]);

  useEffect(() => {
    if (restoreFocusToHeading.current && pendingRemoval === null) {
      restoreFocusToHeading.current = false;
      membersHeadingRef.current?.focus();
    }
  }, [pendingRemoval]);

  const handleSavePolicy = async (): Promise<void> => {
    if (selectedAccess === null || savedAccess === null || policySaving) return;

    const previousAccess = savedAccess;
    const requestedAccess = selectedAccess;
    setSavedAccess(requestedAccess);
    setPolicySaving(true);
    setPolicyError(null);
    setPolicyStatus(null);
    try {
      const policy = await updateOrganizationExternalAgentAccess(
        orgId,
        requestedAccess,
      );
      setSavedAccess(policy.externalAgentAccess);
      setSelectedAccess(policy.externalAgentAccess);
      setPolicyStatus('Saved.');
    } catch (error: unknown) {
      setSavedAccess(previousAccess);
      setPolicyError(
        settingsFailure(
          error,
          settingsActionErrorCopy(error, { action: 'save the setting' }),
        ),
      );
    } finally {
      setPolicySaving(false);
    }
  };

  const handleRemove = async (): Promise<void> => {
    if (pendingRemoval === null || removalBusy) return;
    setRemovalBusy(true);
    setRemovalError(null);
    setRemovalConflict(null);
    try {
      const result = await removeOrganizationFromAgentConnection(
        orgId,
        pendingRemoval.connectionId,
        pendingRemoval.connectionRevision,
      );
      setConnections((current) =>
        current.map((row) =>
          row.connectionId === pendingRemoval.connectionId
            ? {
                ...row,
                ownerRemovedAt: result.ownerRemovedAt,
                connectionRevision: result.connectionRevision,
              }
            : row,
        ),
      );
      restoreFocusToHeading.current = true;
      setPendingRemoval(null);
    } catch (error: unknown) {
      if (error instanceof TeamApiError && error.status === 409) {
        setPendingRemoval(null);
        setRemovalConflict('This agent changed. Refresh and try again.');
        void loadConnections(undefined, false);
      } else {
        recordSurfacedError({
          chokePoint: 'notice',
          surface: 'inline',
          identifier: 'team-external-agent-remove',
          // A structured error reaches the handler each time, so repeats count
          // instead of being dropped as duplicate text sightings.
          error: createAppError('app.unexpected'),
        });
        setRemovalError(
          settingsFailure(
            error,
            settingsActionErrorCopy(error, {
              action: "remove this organization's access",
            }),
          ),
        );
      }
    } finally {
      setRemovalBusy(false);
    }
  };

  return (
    <Surface
      as="section"
      variant="elevated"
      corner="16"
      data-testid="team-external-agents"
    >
      <div className="p-5">
        <div className="flex items-start gap-3">
          <StatusIllustration variant="section-heading" tone="accent">
            <Bot size={18} aria-hidden="true" />
          </StatusIllustration>
          <Stack gap="section" className="min-w-0 flex-1">
            <Stack gap="group">
              <Stack gap="item">
                <Stack gap="tight">
                  <Heading level={2} variant="section">
                    {EXTERNAL_AGENTS_LABEL}
                  </Heading>
                  <p className="text-s fg-secondary">
                    Choose how members&apos; agents can reach this
                    organization&apos;s data.
                  </p>
                </Stack>

                <div className="empty:hidden">
                  <ErrorBanner
                    errorSource="external-agents-card-policy"
                    className=""
                    error={policyError?.copy}
                    details={policyError?.details}
                  />
                </div>
              </Stack>

              <Fieldset
                gap="inline"
                legend={
                  <span className="text-s font-medium fg-primary">
                    Members&apos; access
                  </span>
                }
                disabled={policyLoading || policySaving || savedAccess === null}
              >
                <ChoiceList kind="radio" aria-label="Members' access">
                  {ACCESS_OPTIONS.map((option) => (
                    <ChoiceField
                      key={option.value}
                      layout="row"
                      kind="radio"
                      checked={selectedAccess === option.value}
                      onChange={() => setSelectedAccess(option.value)}
                      data-testid={`team-external-agents-access-${option.value}`}
                      label={
                        <>
                          <span className="block font-medium">
                            {option.label}
                          </span>
                          <span className="mt-0.5 block text-xs fg-secondary">
                            {option.description}
                          </span>
                        </>
                      }
                    />
                  ))}
                </ChoiceList>
              </Fieldset>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs fg-secondary" role="status">
                  {policyStatus}
                </p>
                <Button
                  variant="secondary"
                  size="compact"
                  data-testid="team-external-agents-save"
                  disabled={
                    policyLoading ||
                    policySaving ||
                    savedAccess === null ||
                    selectedAccess === null ||
                    selectedAccess === savedAccess
                  }
                  onClick={() => void handleSavePolicy()}
                >
                  Save
                </Button>
              </div>
            </Stack>

            <div className="flex flex-col gap-5">
              <Divider />
              <div className="flex flex-col gap-4">
                <Stack gap="inline">
                  <Stack gap="item">
                    <Stack gap="tight">
                      <Heading
                        level={3}
                        variant="title"
                        ref={membersHeadingRef}
                        tabIndex={-1}
                      >
                        Members&apos; agents
                      </Heading>
                      <p className="text-s fg-secondary">
                        These are agents your members connected that can reach
                        this organization.
                      </p>
                    </Stack>

                    <div className="empty:hidden">
                      <ErrorBanner
                        errorSource="external-agents-card-removal-conflict"
                        displayErrorCode="external.state_changed"
                        className=""
                        error={removalConflict}
                      />
                    </div>
                    <div className="empty:hidden">
                      <ErrorBanner
                        errorSource="external-agents-card-connections"
                        className=""
                        error={connectionsError?.copy}
                        details={connectionsError?.details}
                      />
                    </div>
                  </Stack>
                  {connectionsError !== null && (
                    <div>
                      <Button
                        variant="secondary"
                        size="compact"
                        data-testid="team-external-agents-retry"
                        disabled={connectionsLoading}
                        onClick={() => void loadConnections(undefined, false)}
                      >
                        Try again
                      </Button>
                    </div>
                  )}
                </Stack>

                {!connectionsLoading &&
                  connectionsError === null &&
                  connections.length === 0 && (
                    <p
                      className="text-s fg-secondary"
                      data-testid="team-external-agents-empty"
                    >
                      No members&apos; agents can reach this organization.
                    </p>
                  )}

                {connections.length > 0 && (
                  <ul className="divide-y">
                    {connections.map((row) => {
                      const toolsId = `team-external-agents-tools-${row.connectionId}`;
                      const expanded =
                        expandedConnectionId === row.connectionId;
                      const hasTools = row.organizationToolAccess.length > 0;

                      return (
                        <li
                          key={row.connectionId}
                          className="py-4 first:pt-0 last:pb-0 flex flex-col gap-2"
                          data-testid={`team-external-agents-row-${row.connectionId}`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <Stack gap="tight" className="min-w-0">
                              <p className="text-s font-medium fg-primary">
                                {row.clientName}
                              </p>
                              <p className="text-xs fg-secondary">
                                {row.memberDisplayName} ·{' '}
                                {EXTERNAL_AGENT_SERVER_COPY[row.server].title}
                              </p>
                            </Stack>
                            {row.ownerRemovedAt === null && (
                              <Button
                                variant="secondary"
                                size="compact"
                                data-testid={`team-external-agents-remove-${row.connectionId}`}
                                aria-label={`Remove ${detail.name} from ${row.clientName} (${row.memberDisplayName})`}
                                onClick={() => {
                                  setRemovalError(null);
                                  setPendingRemoval(row);
                                }}
                              >
                                Remove
                              </Button>
                            )}
                          </div>

                          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs fg-secondary">
                            <span>{CONNECTION_STATUS_LABELS[row.status]}</span>
                            {row.verified === false && <span>Unverified</span>}
                            <span>
                              {row.inclusionMode === 'all'
                                ? 'All organizations'
                                : 'Selected'}
                            </span>
                            {row.ownerRemovedAt !== null && (
                              <span>Removed</span>
                            )}
                            <time dateTime={row.firstIncludedAt}>
                              First connected{' '}
                              {INCLUDED_DATE_FORMATTER.format(
                                new Date(row.firstIncludedAt),
                              )}
                            </time>
                          </div>

                          <div>
                            {hasTools ? (
                              <Stack gap="inline">
                                <div>
                                  <Button
                                    variant="secondary"
                                    size="compact"
                                    aria-expanded={expanded}
                                    aria-controls={toolsId}
                                    aria-label={`${expanded ? 'Hide' : 'Show'} organization tools for ${row.clientName}`}
                                    onClick={() =>
                                      setExpandedConnectionId(
                                        expanded ? null : row.connectionId,
                                      )
                                    }
                                  >
                                    {toolCountLabel(
                                      row.organizationToolAccess.length,
                                    )}
                                    <ChevronDown
                                      size={14}
                                      className={expanded ? 'rotate-180' : ''}
                                      aria-hidden="true"
                                    />
                                  </Button>
                                </div>
                                <ul
                                  id={toolsId}
                                  hidden={!expanded}
                                  className="flex flex-col gap-1 pl-3 text-xs fg-secondary"
                                >
                                  {row.organizationToolAccess.map((tool) => (
                                    <li
                                      key={tool.name}
                                      className="flex flex-wrap gap-x-2"
                                    >
                                      <code>{tool.name}</code>
                                      <span>
                                        {TOOL_ACCESS_LABELS[tool.access]}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </Stack>
                            ) : (
                              <span className="text-xs fg-secondary">
                                No organization tools
                              </span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {nextCursor !== null && (
                  <div>
                    <Button
                      variant="secondary"
                      size="compact"
                      data-testid="team-external-agents-show-more"
                      disabled={connectionsLoading}
                      aria-busy={connectionsLoading}
                      onClick={() => void loadConnections(nextCursor, true)}
                    >
                      <BusyLabel busy={connectionsLoading}>Show more</BusyLabel>
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </Stack>
        </div>

        {pendingRemoval !== null && (
          <ConfirmDialog
            title={`Remove ${detail.name} from this agent?`}
            message={
              <>
                {pendingRemoval.clientName}, connected by{' '}
                {pendingRemoval.memberDisplayName}, will no longer reach{' '}
                {detail.name}&apos;s data. The member&apos;s agent keeps its
                other access, and they can still use it.
              </>
            }
            confirmLabel="Remove"
            busyLabel="Removing…"
            busy={removalBusy}
            errorMessage={removalError?.copy}
            // handleRemove records this failure.
            errorRecordingDisabled
            errorDetails={removalError?.details}
            destructive
            confirmTestId="team-external-agents-remove-confirm"
            onConfirm={() => void handleRemove()}
            onCancel={() => {
              setPendingRemoval(null);
              setRemovalError(null);
            }}
          />
        )}
      </div>
    </Surface>
  );
}
