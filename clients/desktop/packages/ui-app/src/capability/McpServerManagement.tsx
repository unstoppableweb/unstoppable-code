'use client';

import { createPortal } from 'react-dom';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  createContext,
  useContext,
} from 'react';
import {
  Button,
  ConfirmDialog,
  McpConnectionStatusBadge,
  recordedErrorOf,
  SettingsSelect,
} from '@canopy/ui-shared';
import {
  Stack,
  DetailMoreMenu,
  DetailPageActions,
  ErrorBanner,
  Heading,
  Notice,
  DETAIL_FACT_VALUE_OFFSET_CLASS,
  DetailFact,
  DetailFactList,
  StatusToneText,
  Tooltip,
  useContributeDetailMoreItems,
  useItemStateMarks,
  type DetailMoreMenuItem,
  DetailFactError,
  RefreshSpinner,
  UsageRefreshButton,
  useAccountRowSlots,
  useInAccountRow,
} from '@canopy/ui-shared/components';
import { TrashIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  MCP_MANAGEMENT_REASONS,
  mcpAuthStatusBadgeClass,
  mcpAuthStatusBadgeTone,
  mcpAuthStatusLabel,
  mcpDeleteScopeDescription,
  mcpPlacementLabel,
  resolveMcpConnectionBadge,
  type McpCardAuthStatus,
  type McpConnectionStatusSource,
  type McpServerPlacement,
} from '@canopy/ui-shared/lib/mcp-card-display';
import { formatRelativeTime } from '@canopy/ui-shared/lib/format-relative-time';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { HostAction } from '@canopy/ui-shared/lib/host-action';

export type McpAction<F> = HostAction<F>;

export class McpActionRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpActionRefusedError';
  }
}

export interface McpHealthStatusInput extends McpConnectionStatusSource {
  readonly configs: ReadonlyArray<{
    readonly configId: string;
    readonly authStatus: string;
    readonly canRefresh?: boolean;
  }>;
  readonly lastCheckedAt?: string;
}

export interface McpTestConnectionOutcome {
  readonly success: boolean;
  readonly message: string;
  readonly error?: string;
  readonly tools?: readonly string[];
  readonly responseTime?: number;
}

export interface McpHealthConfigOption {
  readonly id: string;
  readonly name: string;
}

const AUTH_STATUSES: ReadonlySet<string> = new Set<McpCardAuthStatus>([
  'unsupported',
  'not_configured',
  'not_connected',
  'connected',
  'expired',
  'error',
]);

function isAuthStatus(value: string): value is McpCardAuthStatus {
  return AUTH_STATUSES.has(value);
}

function defaultFormatTimestamp(iso: string): string {
  return new Date(iso).toLocaleString();
}

function validTimestamp(value: string | undefined): string | undefined {
  return value !== undefined && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function UnavailableReason({
  id,
  testId,
  children,
}: {
  id: string;
  testId: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <p id={id} data-testid={testId} className="sr-only">
      {children}
    </p>
  );
}

function UnavailableTooltip({
  reason,
  children,
}: {
  reason: string | undefined;
  children: JSX.Element;
}): JSX.Element {
  if (reason === undefined) return children;
  return (
    <Tooltip label={reason}>
      <span
        tabIndex={0}
        role="group"
        aria-label={reason}
        className="focus-ring inline-flex"
      >
        {children}
      </span>
    </Tooltip>
  );
}

export interface McpServerHealthSectionProps {
  readonly targetKey: string;
  readonly status?: McpHealthStatusInput;
  readonly accountConnectionStatus?: string;
  readonly configs: readonly McpHealthConfigOption[];
  readonly testableConfigIds?: readonly string[];
  readonly testConnection?: McpAction<
    (configId: string) => Promise<McpTestConnectionOutcome>
  >;
  readonly busy?: boolean;
  readonly onPendingChange?: (pending: boolean) => void;
  readonly onTested?: () => void;
  readonly formatTimestamp?: (iso: string) => string;
  readonly presentation?: 'section' | 'inline' | 'row';
  readonly label?: string;
}

interface KeyedOutcome {
  readonly key: string;
  readonly outcome: McpTestConnectionOutcome;
}

export function McpServerHealthSection(
  props: McpServerHealthSectionProps,
): JSX.Element {
  return <McpServerHealthSectionForTarget key={props.targetKey} {...props} />;
}

function McpServerHealthSectionForTarget({
  targetKey,
  status,
  accountConnectionStatus,
  configs,
  testableConfigIds,
  testConnection,
  busy = false,
  onPendingChange,
  onTested,
  formatTimestamp = defaultFormatTimestamp,
  presentation = 'section',
  label = 'Health',
}: McpServerHealthSectionProps): JSX.Element {
  const reasonId = useId();
  const newCustomize = useItemStateMarks();
  const rowSlots = useAccountRowSlots();
  const inAccountRow = rowSlots !== null;
  const badge = resolveMcpConnectionBadge(status, accountConnectionStatus);
  const lastCheckedAt = validTimestamp(status?.lastCheckedAt);
  const testable = configs.filter(
    (config) =>
      testableConfigIds === undefined || testableConfigIds.includes(config.id),
  );
  const [selectedConfigId, setSelectedConfigId] = useState<string | undefined>(
    testable[0]?.id,
  );
  const effectiveConfigId = testable.some(
    (config) => config.id === selectedConfigId,
  )
    ? selectedConfigId
    : testable[0]?.id;
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [result, setResult] = useState<KeyedOutcome | null>(null);
  const generationRef = useRef(0);

  const resultKey =
    effectiveConfigId === undefined
      ? null
      : `${targetKey}\u0000${effectiveConfigId}`;
  const pendingRef = useRef(false);
  const currentKeyRef = useRef(resultKey);
  currentKeyRef.current = resultKey;
  useEffect(() => {
    generationRef.current += 1;
    pendingRef.current = false;
    setPendingKey(null);
    setResult(null);
    setSelectedConfigId(effectiveConfigId);
    return (): void => {
      generationRef.current += 1;
    };
  }, [targetKey, effectiveConfigId]);

  useEffect(() => {
    onPendingChange?.(pendingKey !== null);
    return (): void => onPendingChange?.(false);
  }, [onPendingChange, pendingKey]);

  const shownResult =
    result !== null && result.key === resultKey ? result.outcome : null;
  const checkFailed = shownResult !== null && !shownResult.success;
  const checkNote = checkFailed
    ? 'Test failed just now'
    : shownResult !== null
      ? ' · tested just now'
      : lastCheckedAt !== undefined
        ? ` · tested ${formatRelativeTime(lastCheckedAt)}`
        : null;
  const setRowCheckFailed = rowSlots?.setCheckFailed;
  useEffect(() => {
    if (setRowCheckFailed === undefined) return undefined;
    setRowCheckFailed(checkFailed);
    return (): void => setRowCheckFailed(false);
  }, [checkFailed, setRowCheckFailed]);
  const pending = pendingKey !== null;

  const handleTest = useCallback(async (): Promise<void> => {
    if (
      testConnection?.available !== true ||
      effectiveConfigId === undefined ||
      resultKey === null ||
      pendingRef.current ||
      busy
    )
      return;
    const generation = generationRef.current;
    pendingRef.current = true;
    setPendingKey(resultKey);
    setResult(null);
    let outcome: McpTestConnectionOutcome;
    try {
      outcome = await testConnection.run(effectiveConfigId);
    } catch (error) {
      outcome = {
        success: false,
        message: 'Connection test failed',
        error: errorText(error, 'The test did not finish.'),
      };
    }
    if (
      generation !== generationRef.current ||
      resultKey !== currentKeyRef.current
    )
      return;
    pendingRef.current = false;
    setPendingKey(null);
    setResult({ key: resultKey, outcome });
    onTested?.();
  }, [busy, effectiveConfigId, onTested, resultKey, testConnection]);

  const testReason =
    testConnection === undefined
      ? undefined
      : !testConnection.available
        ? testConnection.reason
        : testable.length === 0
          ? MCP_MANAGEMENT_REASONS.noConfig
          : undefined;
  const authRows = (status?.configs ?? []).flatMap((config) => {
    if (!isAuthStatus(config.authStatus)) return [];
    const name = configs.find((option) => option.id === config.configId)?.name;
    if (name === undefined) return [];
    return [{ ...config, authStatus: config.authStatus, name }];
  });

  const badgeNode = (
    <McpConnectionStatusBadge
      badge={badge}
      dataTestId="mcp-health-badge"
      providerTestId="mcp-health-provider"
    />
  );
  const lastCheckedNode = (
    <p
      data-testid="mcp-health-last-checked"
      className={
        newCustomize
          ? 'whitespace-nowrap text-xs fg-tertiary'
          : 'text-xs fg-tertiary'
      }
    >
      {lastCheckedAt !== undefined
        ? `Last checked ${formatTimestamp(lastCheckedAt)}`
        : 'No recorded check'}
    </p>
  );
  const authListOf = (rows: typeof authRows): ReactNode =>
    rows.length > 0 && (
      <Stack as="ul" gap="tight">
        {rows.map((config) => (
          <li
            key={config.configId}
            data-testid={`mcp-health-auth-${config.configId}`}
            className="flex items-center gap-2 text-xs fg-secondary"
          >
            <span className="min-w-0 truncate">{config.name}</span>
            {newCustomize ? (
              <StatusToneText
                tone={mcpAuthStatusBadgeTone(
                  config.authStatus,
                  config.canRefresh,
                )}
              >
                {mcpAuthStatusLabel(config.authStatus, config.canRefresh)}
              </StatusToneText>
            ) : (
              <span
                className={mcpAuthStatusBadgeClass(
                  config.authStatus,
                  config.canRefresh,
                )}
              >
                {mcpAuthStatusLabel(config.authStatus, config.canRefresh)}
              </span>
            )}
          </li>
        ))}
      </Stack>
    );
  const configSelect =
    testable.length > 1 ? (
      <SettingsSelect
        aria-label="Configuration to test"
        data-testid="mcp-health-config-select"
        width="fit"
        value={effectiveConfigId ?? null}
        disabled={pending}
        onValueChange={setSelectedConfigId}
        options={testable.map((config) => ({
          value: config.id,
          label: config.name,
        }))}
      />
    ) : null;
  const testButtons = (
    <div className="flex flex-wrap items-center gap-2">
      {configSelect}
      <UnavailableTooltip reason={testReason}>
        <Button
          variant="secondary"
          size="compact"
          data-testid="mcp-health-test"
          disabled={testReason !== undefined || pending || busy}
          aria-describedby={testReason !== undefined ? reasonId : undefined}
          onClick={(): void => {
            void handleTest();
          }}
        >
          {pending ? 'Testing…' : 'Test connection'}
        </Button>
      </UnavailableTooltip>
    </div>
  );
  const rowTestButton = (
    <div className="flex items-center gap-2">
      {configSelect}
      <UnavailableTooltip reason={testReason}>
        {testReason === undefined ? (
          <UsageRefreshButton
            label="Test connection"
            testId="mcp-health-test"
            refreshing={pending}
            disabled={busy}
            onRefresh={(): void => {
              void handleTest();
            }}
          />
        ) : (
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label="Test connection"
            aria-describedby={reasonId}
            disabled
            data-testid="mcp-health-test"
          >
            <RefreshSpinner spinning={false} size="sm" />
          </Button>
        )}
      </UnavailableTooltip>
    </div>
  );
  const testFeedback = (
    <>
      {testReason !== undefined && (
        <UnavailableReason id={reasonId} testId="mcp-health-test-reason">
          {testReason}
        </UnavailableReason>
      )}
      {shownResult !== null && <TestResultPanel outcome={shownResult} />}
    </>
  );

  if (presentation === 'row') {
    const onlyRow =
      configs.length === 1 && authRows.length === 1 ? authRows[0] : undefined;
    const repeatsBadge =
      onlyRow?.authStatus === 'not_configured' ||
      (onlyRow?.authStatus === 'connected' && badge.status === 'connected');
    if (inAccountRow)
      return (
        <>
          {rowSlots.status &&
            checkNote !== null &&
            createPortal(checkNote, rowSlots.status)}
          {testConnection !== undefined &&
            (rowSlots.actions
              ? createPortal(rowTestButton, rowSlots.actions)
              : rowTestButton)}
          <Stack
            as="section"
            gap="inline"
            className="min-w-0 empty:hidden"
            data-testid="mcp-health-section"
            aria-label={label}
          >
            {badge.status === 'connected' ? null : badgeNode}
            {!repeatsBadge && authListOf(authRows)}
            {testReason !== undefined && (
              <span className="sr-only">
                <UnavailableReason
                  id={reasonId}
                  testId="mcp-health-test-reason"
                >
                  {testReason}
                </UnavailableReason>
              </span>
            )}
            {shownResult !== null && <TestResultPanel outcome={shownResult} />}
          </Stack>
        </>
      );
    return (
      <section
        data-testid="mcp-health-section"
        aria-label={label}
        className="flex flex-col gap-1"
      >
        <DetailFactList>
          <DetailFact label="Health">
            {newCustomize ? (
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                  {badgeNode}
                  {lastCheckedNode}
                </span>
                {testConnection !== undefined && (
                  <span className="ml-auto">{testButtons}</span>
                )}
              </span>
            ) : (
              <>
                {badgeNode}
                {lastCheckedNode}
                {testConnection !== undefined && (
                  <span className="ml-auto">{testButtons}</span>
                )}
              </>
            )}
          </DetailFact>
        </DetailFactList>
        <div
          className={`${DETAIL_FACT_VALUE_OFFSET_CLASS} flex flex-col gap-2 empty:hidden`}
        >
          {!repeatsBadge && authListOf(authRows)}
          {testConnection !== undefined && testFeedback}
        </div>
      </section>
    );
  }

  const authList = authListOf(authRows);
  const testControls = (
    <>
      {testButtons}
      {testFeedback}
    </>
  );

  if (presentation === 'inline') {
    return (
      <div
        role="group"
        data-testid="mcp-health-section"
        aria-label={label}
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <Stack gap="tight" className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {badgeNode}
            {lastCheckedNode}
          </div>
          {authList}
        </Stack>
        {testConnection !== undefined && (
          <div className="flex min-w-0 flex-col items-end gap-2">
            {testControls}
          </div>
        )}
      </div>
    );
  }

  return (
    <Stack
      data-testid="mcp-health-section"
      aria-labelledby={`${reasonId}-heading`}
      as="section"
      gap="item"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Heading level={3} variant="title" id={`${reasonId}-heading`}>
          Health
        </Heading>
        {badgeNode}
      </div>
      {lastCheckedNode}
      {authList}
      {testConnection !== undefined && (
        <Stack gap="inline">{testControls}</Stack>
      )}
    </Stack>
  );
}

function TestResultPanel({
  outcome,
}: {
  outcome: McpTestConnectionOutcome;
}): JSX.Element {
  const showError =
    outcome.error !== undefined && outcome.error !== outcome.message;
  const tools = outcome.tools ?? [];
  const showTools = tools.length > 0;
  return (
    <Notice
      errorSource="mcp-health-result"
      intent={outcome.success ? 'positive' : 'destructive'}
      role="status"
      data-testid="mcp-health-result"
      data-success={outcome.success ? 'true' : 'false'}
      title={outcome.success ? 'Connection succeeded' : "Couldn't connect"}
      actions={
        outcome.responseTime !== undefined ? (
          <span className="tabular-nums">
            {`${Math.round(outcome.responseTime)} ms`}
          </span>
        ) : undefined
      }
      detail={
        showError || showTools ? (
          <>
            {showError && (
              <p
                data-testid="mcp-health-result-error"
                className={`break-words ${REPLAY_BLOCK_CLASS}`}
              >
                {outcome.error}
              </p>
            )}
            {showTools && (
              <p
                data-testid="mcp-health-result-tools"
                className={`break-words ${REPLAY_BLOCK_CLASS}`}
              >
                {`${tools.length} tool${tools.length === 1 ? '' : 's'}: ${tools.join(', ')}`}
              </p>
            )}
          </>
        ) : undefined
      }
    >
      <span className={REPLAY_BLOCK_CLASS}>{outcome.message}</span>
    </Notice>
  );
}

export interface McpAccountActionPort {
  readonly label: string;
  readonly action: McpAction<() => void | Promise<void>>;
}

export interface McpServerManagementActionsProps {
  readonly targetKey: string;
  readonly onConfirmationChange?: (open: boolean) => void;
  readonly serverName: string;
  readonly placement: McpServerPlacement;
  readonly deleteScope?:
    | McpServerPlacement
    | 'device-and-cloud'
    | 'device-retaining-cloud';
  readonly account?: McpAccountActionPort;
  readonly copyToCloud?: McpAction<() => Promise<void>>;
  readonly moveToCloud?: McpAction<() => Promise<void>>;
  readonly moveToDevice?: McpAction<() => Promise<void>>;
  readonly deleteServer?: McpAction<() => Promise<void>>;
  readonly onDeleted?: () => void;
  readonly busy?: boolean;
  readonly onPendingChange?: (pending: boolean) => void;
  readonly registerErrorClearer?: (clear: () => void) => () => void;
}

type ManagementActionId =
  | 'account'
  | 'copy-cloud'
  | 'move-cloud'
  | 'move-device'
  | 'delete';

interface ActionRowSpec {
  readonly id: ManagementActionId;
  readonly label: string;
  readonly pendingLabel: string;
  readonly action: McpAction<() => void | Promise<void>>;
}

export function McpServerManagementActions(
  props: McpServerManagementActionsProps,
): JSX.Element {
  return (
    <McpServerManagementActionsForTarget key={props.targetKey} {...props} />
  );
}

function McpServerManagementActionsForTarget({
  onConfirmationChange,
  serverName,
  placement,
  deleteScope,
  account,
  copyToCloud,
  moveToCloud,
  moveToDevice,
  deleteServer,
  onDeleted,
  busy = false,
  onPendingChange,
  registerErrorClearer,
}: McpServerManagementActionsProps): JSX.Element {
  const idPrefix = useId();
  const inlineError = useItemStateMarks();
  const rowSlots = useAccountRowSlots();
  const inAccountRow = rowSlots !== null;
  const [pending, setPending] = useState<ManagementActionId | null>(null);
  const pendingRef = useRef<ManagementActionId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<{
    readonly text: string;
    readonly failed: boolean;
    readonly recorded?: boolean;
  } | null>(null);
  useEffect(
    (): (() => void) | undefined =>
      registerErrorClearer?.((): void => {
        setError(null);
        setDeleteError(null);
      }),
    [registerErrorClearer],
  );
  const deleteRef = useRef(deleteServer);
  deleteRef.current = deleteServer;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    onPendingChange?.(pending !== null || confirmingDelete);
    return (): void => onPendingChange?.(false);
  }, [confirmingDelete, onPendingChange, pending]);
  useEffect(() => {
    onConfirmationChange?.(confirmingDelete);
    return (): void => onConfirmationChange?.(false);
  }, [confirmingDelete, onConfirmationChange]);

  const begin = (id: ManagementActionId): boolean => {
    if (pendingRef.current !== null || busy) return false;
    pendingRef.current = id;
    setPending(id);
    setError(null);
    return true;
  };
  const end = (): void => {
    pendingRef.current = null;
    setPending(null);
  };

  const runAction = async (
    id: ManagementActionId,
    run: () => void | Promise<void>,
  ): Promise<void> => {
    if (!begin(id)) return;
    try {
      await run();
    } catch (caught) {
      if (mounted.current)
        setError(errorText(caught, 'The action did not finish.'));
    } finally {
      end();
    }
  };

  const confirmDelete = async (): Promise<void> => {
    const current = deleteRef.current;
    if (current?.available !== true) {
      setDeleteError({
        text:
          current?.available === false
            ? current.reason
            : 'This server can no longer be deleted here.',
        failed: false,
      });
      return;
    }
    if (!begin('delete')) return;
    setDeleteError(null);
    try {
      await current.run();
    } catch (caught) {
      if (!mounted.current) return;
      setDeleteError({
        text: errorText(caught, 'The server could not be deleted.'),
        failed: !(caught instanceof McpActionRefusedError),
        recorded: recordedErrorOf(caught) !== undefined,
      });
      end();
      return;
    }
    if (!mounted.current) return;
    end();
    setConfirmingDelete(false);
    onDeleted?.();
  };

  const rows: ActionRowSpec[] = [];
  if (account)
    rows.push({
      id: 'account',
      label: account.label,
      pendingLabel: 'Working…',
      action: account.action,
    });
  if (copyToCloud)
    rows.push({
      id: 'copy-cloud',
      label: 'Add to cloud',
      pendingLabel: 'Adding…',
      action: copyToCloud,
    });
  if (moveToCloud)
    rows.push({
      id: 'move-cloud',
      label: 'Move to cloud',
      pendingLabel: 'Moving…',
      action: moveToCloud,
    });
  if (moveToDevice)
    rows.push({
      id: 'move-device',
      label: 'Move to device',
      pendingLabel: 'Moving…',
      action: moveToDevice,
    });

  const runLatest = useRef(runAction);
  runLatest.current = runAction;
  const menuRows = rows.map((row) => ({
    id: row.id,
    label: pending === row.id ? row.pendingLabel : row.label,
    enabled: row.action.available && pending === null && !busy,
    reason: row.action.available ? undefined : row.action.reason,
    run: row.action.available ? row.action.run : undefined,
  }));
  const menuRowsLatest = useRef(menuRows);
  menuRowsLatest.current = menuRows;
  const menuShape = JSON.stringify(
    menuRows.map(({ id, label, enabled, reason }) => [
      id,
      label,
      enabled,
      reason,
    ]),
  );
  useEffect(() => {
    if (rowSlots === null) return undefined;
    return rowSlots.contributeMenuItems(
      `mcp-management-${idPrefix}`,
      menuRowsLatest.current.map(({ id, label, enabled, reason }) => ({
        id: `mcp-management-${id}`,
        label,
        disabled: !enabled,
        ...(reason === undefined ? {} : { disabledReason: reason }),
        onSelect: (): void => {
          const run = menuRowsLatest.current.find((row) => row.id === id)?.run;
          if (run) void runLatest.current(id, run);
        },
      })),
    );
  }, [idPrefix, menuShape, rowSlots]);

  const reasonIds = new Map<string, string>();
  const reasonLines = rows.flatMap((row) => {
    if (row.action.available || reasonIds.has(row.action.reason)) return [];
    const id = `${idPrefix}-${row.id}-reason`;
    reasonIds.set(row.action.reason, id);
    return [
      <UnavailableReason
        key={id}
        id={id}
        testId={`mcp-management-${row.id}-reason`}
      >
        {row.action.reason}
      </UnavailableReason>,
    ];
  });

  const openDeleteConfirmation = (): void => {
    if (
      deleteRef.current?.available !== true ||
      pendingRef.current !== null ||
      busy
    )
      return;
    setDeleteError(null);
    setConfirmingDelete(true);
  };
  const deleteItems: readonly DetailMoreMenuItem[] = deleteServer
    ? [
        {
          id: `${idPrefix}-delete`,
          label: pending === 'delete' ? 'Deleting…' : 'Delete…',
          icon: <TrashIcon />,
          testId: 'mcp-management-delete',
          onSelect: openDeleteConfirmation,
          disabled: !deleteServer.available || pending !== null || busy,
          ...(deleteServer.available ? {} : { reason: deleteServer.reason }),
          destructive: true,
        },
      ]
    : [];
  const deleteInHostMenu = useContributeDetailMoreItems(
    `mcp-management-${idPrefix}`,
    deleteItems,
  );

  const actionButtonItems =
    rows.length > 0 ? (
      <>
        {rows.map((row) => {
          const reasonId = row.action.available
            ? undefined
            : reasonIds.get(row.action.reason);
          return (
            <UnavailableTooltip
              key={row.id}
              reason={row.action.available ? undefined : row.action.reason}
            >
              <Button
                variant="secondary"
                size="compact"
                data-testid={`mcp-management-${row.id}`}
                disabled={!row.action.available || pending !== null || busy}
                aria-describedby={reasonId}
                onClick={(): void => {
                  if (!row.action.available) return;
                  void runAction(row.id, row.action.run);
                }}
              >
                {pending === row.id ? row.pendingLabel : row.label}
              </Button>
            </UnavailableTooltip>
          );
        })}
      </>
    ) : null;
  const actionButtons = actionButtonItems ? (
    <span className="ml-auto flex flex-wrap items-center justify-end gap-2">
      {actionButtonItems}
    </span>
  ) : null;

  return (
    <section
      data-testid="mcp-management-section"
      aria-label="Placement"
      className={inAccountRow ? 'contents' : 'flex flex-col gap-1'}
    >
      {inAccountRow ? null : (
        <DetailFactList>
          <DetailFact label="Placement">
            <span
              data-testid="mcp-management-placement"
              data-placement={placement}
            >
              {mcpPlacementLabel(placement)}
            </span>
            {actionButtons}
          </DetailFact>
        </DetailFactList>
      )}
      <div
        className={`${inAccountRow ? '' : `${DETAIL_FACT_VALUE_OFFSET_CLASS} `}flex flex-col gap-2 empty:hidden`}
      >
        {inAccountRow ? null : reasonLines}
        {inlineError ? (
          error && (
            <DetailFactError error={error} testId="mcp-management-error" />
          )
        ) : (
          <ErrorBanner
            errorSource="mcp-management-error"
            className=""
            error={error}
            testId="mcp-management-error"
          />
        )}
        {!deleteInHostMenu && deleteItems.length > 0 && (
          <DetailPageActions
            more={
              <DetailMoreMenu
                name={serverName}
                items={deleteItems}
                triggerTestId="mcp-management-more"
                menuTestId="mcp-management-menu"
                placement="bottom-right"
              />
            }
          />
        )}
        {confirmingDelete && (
          <ConfirmDialog
            title={`Delete ${serverName}?`}
            message={mcpDeleteScopeDescription(
              serverName,
              deleteScope ?? placement,
            )}
            confirmLabel="Delete"
            busyLabel="Deleting…"
            busy={pending === 'delete'}
            {...(deleteError?.failed === false || deleteError?.recorded === true
              ? {
                  errorMessage: deleteError.text,
                  errorRecordingDisabled: true as const,
                }
              : {
                  errorMessage: deleteError?.text,
                  errorSource: 'mcp-server-delete',
                })}
            destructive
            dataTestId="mcp-management-delete-dialog"
            confirmTestId="mcp-management-delete-confirm"
            cancelTestId="mcp-management-delete-cancel"
            onConfirm={(): void => {
              void confirmDelete();
            }}
            onCancel={(): void => {
              if (pendingRef.current === 'delete') return;
              setConfirmingDelete(false);
              setDeleteError(null);
            }}
          />
        )}
      </div>
    </section>
  );
}

const McpPlacementSlotContext = createContext<HTMLElement | null>(null);

export const McpPlacementSlotProvider = McpPlacementSlotContext.Provider;

export interface McpServerManagementCardProps {
  readonly health: Omit<McpServerHealthSectionProps, 'presentation' | 'label'>;
  readonly management: McpServerManagementActionsProps;
}

export function McpServerManagementCard({
  health,
  management,
}: McpServerManagementCardProps): JSX.Element {
  const placementSlot = useContext(McpPlacementSlotContext);
  const inAccountRow = useInAccountRow();
  if (inAccountRow)
    return (
      <Stack
        gap="inline"
        role="group"
        data-testid="mcp-management-card"
        aria-label="Server management"
        className="min-w-0"
      >
        <McpServerHealthSection {...health} presentation="row" />
        <McpServerManagementActions {...management} />
      </Stack>
    );
  return (
    <div
      role="group"
      data-testid="mcp-management-card"
      aria-label="Server management"
      className="flex flex-col gap-1"
    >
      <McpServerHealthSection {...health} presentation="row" />
      {placementSlot ? (
        createPortal(
          <McpServerManagementActions {...management} />,
          placementSlot,
        )
      ) : (
        <McpServerManagementActions {...management} />
      )}
    </div>
  );
}
