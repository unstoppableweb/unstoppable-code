'use client';

import {
  Fragment,
  useId,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import {
  ActionMenuRowStyle,
  Button,
  Dot,
  formatCreditsLeft,
  formatUsageLeft,
  formatUsagePercent,
  getUsageRingTone,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
  MenuLabel,
  MenuStatusRow,
  ModelProviderIcon,
  ProgressRing,
  Tooltip,
  UsageIndicatorAccountLimitRow,
  UsageMeter,
  usageRemainingPercent,
} from '@canopy/ui-shared/components';
import {
  ChevronRightMediumIcon,
  LoginIcon,
  OtherProvidersIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SIDEBAR_USAGE_ALERT_TEXT,
  SIDEBAR_USAGE_POOL_AVERAGE_LABEL,
  sidebarAccountUsageAlert,
  sidebarAccountUsageTone,
  sidebarUsageGroupPercent,
  sidebarUsageLimitTitle,
  sidebarUsageTooltip,
  sidebarUsagePoolAccountLimit,
  sidebarUsagePoolAccountState,
  sidebarUsagePoolStatus,
  type SidebarAccountUsage,
  type SidebarUsageAccount,
  type SidebarUsageGroup,
  type SidebarUsagePool,
} from './sidebar-account-usage';

interface UsageRowProps {
  readonly usage: SidebarAccountUsage;
  readonly rowRef: RefObject<HTMLDivElement | null>;
  readonly openKey: string | null;
  readonly suppressTooltips: boolean;
  readonly onOpenChange: (key: string | null) => void;
}

function SidebarUsageItem({
  group,
  usage,
  rowRef,
  openKey,
  suppressTooltips,
  onOpenChange,
}: UsageRowProps & { readonly group: SidebarUsageGroup }): JSX.Element {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const open = openKey === group.key;
  const { single } = group;
  const setOpen = (next: boolean): void => {
    onOpenChange(next ? group.key : null);
    if (next && !open && usage.onOpen) {
      const providers = group.accounts
        .filter(
          (account) => !usage.onReconnect || account.status === 'connected',
        )
        .map((account) => account.provider);
      if (providers.length) usage.onOpen(providers);
    }
  };
  const name = single?.name ?? 'Other providers';
  const provider = single?.provider ?? 'others';
  const used = sidebarUsageGroupPercent(group);
  const alert = group.accounts.map(sidebarAccountUsageAlert).find(Boolean);
  const state =
    used === null ? (alert ?? 'no-data') : sidebarAccountUsageTone(used);
  const lines = group.accounts.map((account) =>
    sidebarUsageTooltip(account, !single),
  );
  const tooltip = single
    ? lines[0]
    : lines.map((line, index) => (
        <span key={group.accounts[index].key} className="block">
          {line}
        </span>
      ));
  return (
    <>
      <Tooltip label={tooltip} suppressed={suppressTooltips}>
        <Button
          ref={buttonRef}
          variant="ghost"
          size="md"
          iconOnly
          touchArea="grown"
          aria-label={`${name}, ${lines.join(', ')}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          data-testid={`sidebar-account-usage-chip-${provider}`}
          data-usage-state={state === 'login' ? 'needs-reconnect' : state}
          onClick={() => setOpen(!open)}
        >
          <span
            className="relative inline-flex size-6 shrink-0 items-center justify-center"
            aria-hidden="true"
          >
            {used !== null ? (
              <ProgressRing
                size="large"
                value={usageRemainingPercent(used)}
                tone={getUsageRingTone(used)}
                className="absolute"
              />
            ) : null}
            {single ? (
              <ModelProviderIcon provider={provider} size="xs" />
            ) : (
              <OtherProvidersIcon size="xs" />
            )}
            {alert ? (
              <Dot
                tone="danger"
                className="absolute right-0 top-0"
                data-testid={`sidebar-account-usage-alert-${provider}`}
              />
            ) : null}
          </span>
        </Button>
      </Tooltip>
      <Menu
        id={panelId}
        anchorRef={buttonRef}
        open={open}
        onOpenChange={setOpen}
        aria-label={`${name} usage`}
        placement="top-center"
        outsidePressClickThroughRef={rowRef}
        sizing="custom"
        className={
          group.accounts.some((account) => account.pool) ? 'w-80' : 'w-73'
        }
        data-testid="sidebar-account-usage-card"
      >
        <ActionMenuRowStyle>
          <SidebarUsageMenuItems group={group} usage={usage} />
        </ActionMenuRowStyle>
      </Menu>
    </>
  );
}

export function SidebarAccountUsageRow({
  groups,
  ...props
}: UsageRowProps & {
  readonly groups: readonly SidebarUsageGroup[];
}): JSX.Element {
  return (
    <div
      className="flex shrink-0 items-center"
      data-testid="sidebar-account-usage-row"
    >
      {groups.map((group) => (
        <SidebarUsageItem key={group.key} group={group} {...props} />
      ))}
    </div>
  );
}

function SidebarUsagePoolLines({
  provider,
  pool,
  nowMs,
}: {
  readonly provider: string;
  readonly pool: SidebarUsagePool;
  readonly nowMs: number;
}): JSX.Element {
  return (
    <>
      {pool.usedPercent !== null || pool.ready > 0 ? (
        <MenuStatusRow data-testid={`sidebar-account-usage-pool-${provider}`}>
          {SIDEBAR_USAGE_POOL_AVERAGE_LABEL}
          <MenuItemTrailing>
            {pool.usedPercent === null
              ? 'Usage not reported'
              : formatUsagePercent(usageRemainingPercent(pool.usedPercent))}
          </MenuItemTrailing>
        </MenuStatusRow>
      ) : null}
      {pool.usedPercent !== null ? (
        <div className="px-2 pb-1.5">
          <UsageMeter
            percentage={pool.usedPercent}
            label={SIDEBAR_USAGE_POOL_AVERAGE_LABEL}
            showRemaining
          />
        </div>
      ) : null}
      <MenuLabel
        className="whitespace-normal!"
        data-testid={`sidebar-account-usage-pool-status-${provider}`}
      >
        {sidebarUsagePoolStatus(pool, nowMs)}
      </MenuLabel>
      {pool.accounts.map((entry) => {
        const state = sidebarUsagePoolAccountState(entry, nowMs);
        const limit = sidebarUsagePoolAccountLimit(entry, nowMs);
        const value =
          state ??
          (entry.usedPercent === null
            ? null
            : formatUsageLeft(entry.usedPercent));
        return (
          <Fragment key={entry.key}>
            <MenuStatusRow
              data-testid={`sidebar-account-usage-pool-account-${provider}`}
            >
              <span
                className={`${REPLAY_BLOCK_CLASS} min-w-0 truncate`}
                title={entry.label ?? undefined}
              >
                {entry.label ?? 'Unnamed account'}
                {entry.plan ? ` · ${entry.plan}` : null}
              </span>
              <MenuItemTrailing
                className="whitespace-nowrap"
                title={value ?? undefined}
                data-testid={`sidebar-account-usage-pool-account-value-${provider}`}
              >
                {value}
              </MenuItemTrailing>
            </MenuStatusRow>
            {state === null && entry.usedPercent !== null ? (
              <div className="px-2 pb-1.5">
                <UsageMeter
                  percentage={entry.usedPercent}
                  label="Account remaining"
                  showRemaining
                />
              </div>
            ) : null}
            {limit !== null ? (
              <MenuLabel
                className="whitespace-normal!"
                data-testid={`sidebar-account-usage-pool-account-limit-${provider}`}
              >
                {limit}
              </MenuLabel>
            ) : null}
          </Fragment>
        );
      })}
    </>
  );
}

function SidebarUsageSection({
  account,
  grouped,
  nowMs,
  onReconnect,
}: {
  readonly account: SidebarUsageAccount;
  readonly grouped: boolean;
  readonly nowMs: number;
  readonly onReconnect: SidebarAccountUsage['onReconnect'];
}): JSX.Element {
  const alert = sidebarAccountUsageAlert(account);
  const source =
    !grouped && account.accountLabel
      ? account.plan || account.name
      : [account.name, account.plan, account.pool?.routing]
          .filter(Boolean)
          .join(' · ');
  return (
    <>
      <MenuLabel
        spacing="relaxed"
        data-testid={`sidebar-account-usage-account-${account.provider}`}
      >
        <span className="flex min-w-0 items-center justify-between gap-2">
          <Tooltip
            label={source}
            whenClipped
            tone="inverse"
            className={account.accountLabel ? 'max-w-2/3' : 'max-w-full'}
          >
            <span className="truncate fg-primary">{source}</span>
          </Tooltip>
          {account.accountLabel ? (
            <Tooltip
              label={account.accountLabel}
              whenClipped
              tone="inverse"
              allowShrink
              showOnTouch
              replayBlock
            >
              <span className={`${REPLAY_BLOCK_CLASS} truncate`}>
                {account.accountLabel}
              </span>
            </Tooltip>
          ) : null}
        </span>
      </MenuLabel>
      {account.pool ? (
        <SidebarUsagePoolLines
          provider={account.provider}
          pool={account.pool}
          nowMs={nowMs}
        />
      ) : alert ? (
        <MenuStatusRow
          data-testid={`sidebar-account-usage-alert-line-${account.provider}`}
        >
          {SIDEBAR_USAGE_ALERT_TEXT[alert]}
        </MenuStatusRow>
      ) : (
        <>
          {account.limits.map((limit) => (
            <div
              key={limit.key}
              role="status"
              className="px-2 py-1.5"
              data-testid={`sidebar-account-usage-limit-${account.provider}-${limit.key}`}
            >
              <UsageIndicatorAccountLimitRow
                limit={{
                  id: limit.key,
                  label: sidebarUsageLimitTitle(limit.title),
                  usedPercent: limit.usedPercent,
                  resetsAt: limit.resetsAt,
                }}
                showRemaining
              />
            </div>
          ))}
          {account.remainingCredits !== undefined ? (
            <>
              {account.limits.length > 0 ? <MenuDivider /> : null}
              <MenuStatusRow>
                Credits
                <MenuItemTrailing>
                  {formatCreditsLeft(account.remainingCredits)}
                </MenuItemTrailing>
              </MenuStatusRow>
            </>
          ) : account.limits.length === 0 ? (
            <MenuStatusRow>
              {account.note ?? 'Usage not reported'}
            </MenuStatusRow>
          ) : null}
        </>
      )}
      {alert === 'login' && onReconnect ? (
        <MenuItem
          onClick={() => onReconnect(account.key)}
          aria-label={`Log in to ${account.name}`}
          data-testid={`sidebar-account-usage-reconnect-${account.provider}`}
        >
          <MenuItemIcon>
            <LoginIcon />
          </MenuItemIcon>
          {grouped ? `Log in to ${account.name}` : 'Log in'}
        </MenuItem>
      ) : null}
      <MenuDivider />
    </>
  );
}

function SidebarUsageMenuItems({
  group,
  usage,
}: {
  readonly group: SidebarUsageGroup;
  readonly usage: SidebarAccountUsage;
}): JSX.Element {
  const [nowMs] = useState(() => Date.now());
  const { single } = group;
  return (
    <>
      {group.accounts.map((account) => (
        <SidebarUsageSection
          key={account.key}
          account={account}
          grouped={!single}
          nowMs={nowMs}
          onReconnect={usage.onReconnect}
        />
      ))}
      <MenuItem
        onClick={usage.onManage}
        data-testid="sidebar-account-usage-manage"
      >
        Manage usage
        <MenuItemTrailing tone="quaternary">
          <ChevronRightMediumIcon size="sm" aria-hidden="true" />
        </MenuItemTrailing>
      </MenuItem>
    </>
  );
}
