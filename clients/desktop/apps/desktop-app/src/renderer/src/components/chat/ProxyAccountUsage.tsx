import { useEffect, useState, type JSX, type ReactNode } from 'react';
import {
  accountProxyAccountKey,
  accountProxyAccountsForHarness,
  type AccountProxyHarness,
} from '@canopy/desktop-shared/lib/account-proxy';
import { projectAccountProxyUsageAccount } from '@canopy/desktop-shared/lib/account-proxy-usage-projection';
import type {
  AccountProxyAccount,
  AccountProxyChatPinView,
  AccountProxyChatRequest,
  AccountProxyPendingChatRoute,
  AccountProxyPinProblemCode,
  AccountProxySessionAccount,
} from '@canopy/desktop-shared/types/account-proxy';
import type { CostProxyAccountRow } from '@canopy/protocol/cost-view';
import {
  providerAccountUsageLeadWindowId,
  providerAccountUsageStatusText,
  providerAccountUsageSummaryLimits,
  UsageAccountConnectorNote,
  UsageAccountNativeSignInChoice,
  UsageAccountProxyGroupLabel,
  UsageAccountRoutingChoice,
  UsageAccountRoutingStatus,
  UsageIndicatorAccountSummary,
  UsageSectionHeader,
  UsageTextAction,
  type UsageAccountRoutingPending,
  type UsageIndicatorAccountPin,
  type UsageIndicatorAccountSummaryProps,
} from '@canopy/ui-shared/components';
import { ClaudeIcon, CodexIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useMinuteClock } from '@canopy/ui-shared';
import {
  formatProxyAccountShare,
  proxyAccountName,
} from '@canopy/ui-shared/components/cost';
import { brandText } from '@/lib/brand';
import {
  ACCOUNT_PROXY_AUTOMATIC_DEFAULT,
  ACCOUNT_PROXY_SETTINGS_TITLE,
  ACCOUNT_PROXY_VIA_LABEL,
  accountProxyClock,
  accountProxyPlanLabel,
  accountProxyPoolNotice,
  accountProxyProviderLabel,
} from '@/components/settings/account-proxy/accountProxyCopy';
import {
  refreshAccountProxyStatus,
  useAccountProxyStatus,
} from '@/stores/accountProxyStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProxyUsageExpandedStore } from '@/stores/proxyUsageExpandedStore';
import { useNativeAccountIdentity } from './useNativeAccountIdentity';
import { useProxyChatPin, type ProxyChatPinState } from './useProxyChatPin';

const MAX_SHOWN_ACCOUNTS = 3;

interface ProxyUsageRow {
  readonly accountKey: string;
  readonly provider: string | undefined;
  readonly name: string;
  readonly share: string;
  readonly account: AccountProxyAccount | undefined;
}

function summaryLimits(
  account: AccountProxyAccount | undefined,
): UsageIndicatorAccountSummaryProps['limits'] {
  return account
    ? providerAccountUsageSummaryLimits(
        projectAccountProxyUsageAccount(account),
      )
    : [];
}

function restingUntil(
  account: AccountProxyAccount | undefined,
): number | undefined {
  return account?.status === 'cooling' && account.availableAt !== null
    ? account.availableAt
    : undefined;
}

function cardLimits(
  account: AccountProxyAccount | undefined,
  backAt: number | undefined,
): UsageIndicatorAccountSummaryProps['limits'] {
  const limits = summaryLimits(account);
  if (backAt === undefined) return limits;
  return limits.map((limit) => {
    if (limit.resetsAt === undefined) return limit;
    const resetsAt = new Date(limit.resetsAt).getTime();
    if (!Number.isFinite(resetsAt) || Math.abs(resetsAt - backAt) > 60_000) {
      return limit;
    }
    const repeated = { ...limit };
    delete repeated.resetsAt;
    return repeated;
  });
}

function cardStatus(
  account: AccountProxyAccount | undefined,
  nowMs: number,
): string | undefined {
  if (!account) return undefined;
  const projected = projectAccountProxyUsageAccount(account);
  return projected.error
    ? providerAccountUsageStatusText(projected, nowMs)
    : undefined;
}

const PIN_PROBLEM_TITLES: Readonly<Record<AccountProxyPinProblemCode, string>> =
  {
    limited: 'Limit reached',
    removed: 'Account removed',
    replaced: 'Account replaced',
    disabled: 'Account turned off',
    'signed-out': 'Login needed',
    route: 'No route to this account',
    connection: 'On another proxy',
    unchecked: "Couldn't check the account",
  };

function pinProblemNotice(
  view: AccountProxyChatPinView,
): UsageIndicatorAccountPin['problem'] {
  const problem = view.problem;
  if (!problem) return undefined;
  return {
    title: PIN_PROBLEM_TITLES[problem.code],
    body:
      problem.code === 'limited'
        ? `${problem.message} This chat stays pinned and waits for it. Choose another account or Automatic to continue now.`
        : problem.code === 'unchecked'
          ? `${problem.message} This chat stays pinned to it; nothing goes to another account. Choose another account or Automatic to change that.`
          : `${problem.message} This chat stays pinned and nothing goes to another account. Choose another account or Automatic.`,
  };
}

function authIndexOf(
  accountKey: string,
  connectionId: string | undefined,
): string | undefined {
  if (connectionId === undefined) return undefined;
  const prefix = accountProxyAccountKey(connectionId, '');
  return accountKey.startsWith(prefix)
    ? accountKey.slice(prefix.length)
    : undefined;
}

function providerMark(provider: string | undefined): JSX.Element | undefined {
  if (provider === 'claude') return <ClaudeIcon size={12} />;
  if (provider === 'codex') return <CodexIcon size={12} />;
  return undefined;
}

function ProxyAccountsSection({
  label = 'Proxy accounts',
  collapsed,
  onToggle,
  onManage,
  children,
}: {
  readonly label?: string;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly onManage: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div
      data-testid="usage-indicator-proxy-accounts"
      className={`flex flex-col gap-3 ${collapsed ? '' : '-mb-3'}`}
    >
      <UsageSectionHeader
        label={label}
        expanded={!collapsed}
        onToggle={onToggle}
        testId="usage-indicator-proxy-section-toggle"
        action={
          <UsageTextAction
            label="Manage"
            ariaLabel="Manage proxy accounts"
            onClick={onManage}
          />
        }
      />
      {collapsed ? null : children}
    </div>
  );
}

function poolStatus(
  detail: string | null,
  only: AccountProxyAccount | undefined,
  nowMs: number,
): string {
  const via =
    detail === null
      ? ACCOUNT_PROXY_VIA_LABEL
      : `${ACCOUNT_PROXY_VIA_LABEL} · ${detail}`;
  const usage = only
    ? providerAccountUsageStatusText(
        projectAccountProxyUsageAccount(only),
        nowMs,
      )
    : undefined;
  return usage === undefined ? via : `${via}. ${usage}`;
}

function useSessionAccounts(
  chat: AccountProxyChatRequest | undefined,
): readonly AccountProxySessionAccount[] {
  const [accounts, setAccounts] = useState<
    readonly AccountProxySessionAccount[]
  >([]);
  const projectId = chat?.projectId;
  const worktreeId = chat?.worktreeId;
  const chatId = chat?.chatId;
  useEffect(() => {
    const accountProxy =
      typeof window !== 'undefined' ? window.api?.accountProxy : undefined;
    if (!accountProxy || !projectId || !worktreeId || !chatId) return;
    let active = true;
    accountProxy.sessionAccounts({ projectId, worktreeId, chatId }).then(
      (next) => {
        if (active) setAccounts(next);
      },
      () => undefined,
    );
    return (): void => {
      active = false;
    };
  }, [projectId, worktreeId, chatId]);
  return accounts;
}

export function ProxyAccountUsage({
  accounts,
  harness,
  chat,
  model,
  sessionOnProxy = true,
  nativeFallback,
  turnActive = false,
}: {
  readonly accounts: readonly CostProxyAccountRow[];
  readonly harness: AccountProxyHarness;
  readonly chat?: AccountProxyChatRequest;
  readonly model?: string;
  readonly sessionOnProxy?: boolean;
  readonly nativeFallback?: ReactNode;
  readonly turnActive?: boolean;
}): JSX.Element | null {
  const status = useAccountProxyStatus();
  const expandedAccounts = useProxyUsageExpandedStore(
    (state) => state.expanded,
  );
  const toggleAccount = useProxyUsageExpandedStore((state) => state.toggle);
  const sectionCollapsed = useProxyUsageExpandedStore(
    (state) => state.sectionCollapsed,
  );
  const toggleSection = useProxyUsageExpandedStore(
    (state) => state.toggleSection,
  );
  useEffect(() => {
    void refreshAccountProxyStatus({ refreshUsage: true });
  }, []);
  const openSettings = useNavigationStore((state) => state.openSettings);
  const sessionAccounts = useSessionAccounts(chat);
  const pinning = useProxyChatPin({
    chat,
    harness,
    model,
    refreshedAt: status?.refreshedAt,
    turnActive,
  });
  const nativeIdentity = useNativeAccountIdentity('claude');
  const [accountsShown, setAccountsShown] = useState(false);
  const nowMs = useMinuteClock();
  const onManage = (): void => openSettings('account-proxy');
  const connectionId = status?.connection?.id;
  const byKey = new Map(
    connectionId === undefined
      ? []
      : (status?.accounts ?? []).map((account) => [
          accountProxyAccountKey(connectionId, account.authIndex),
          account,
        ]),
  );
  const turns = accounts.reduce((total, row) => total + row.turnShare, 0);
  const rows: ProxyUsageRow[] = accounts.map((row) => {
    const account = byKey.get(row.accountKey);
    return {
      accountKey: row.accountKey,
      provider: account?.provider ?? row.provider,
      name: proxyAccountName({ ...row, label: account?.label ?? row.label }),
      share: formatProxyAccountShare(row.turnShare, turns),
      account,
    };
  });
  const current = sessionAccounts.find((entry) => entry.current);
  const currentConnectionId = current?.connectionId;
  if (current !== undefined && currentConnectionId !== undefined) {
    const accountKey = accountProxyAccountKey(
      currentConnectionId,
      current.authIndex,
    );
    const index = rows.findIndex((row) => row.accountKey === accountKey);
    const account = byKey.get(accountKey);
    const provider = account?.provider ?? current.provider ?? harness;
    const [currentRow] =
      index >= 0
        ? rows.splice(index, 1)
        : [
            {
              accountKey,
              provider,
              name: proxyAccountName({
                accountKey,
                label: account?.label ?? current.label ?? '',
                provider,
              }),
              share: formatProxyAccountShare(0, turns),
              account,
            },
          ];
    if (currentRow) rows.unshift(currentRow);
  }

  const pinView = pinning.view;
  const pinConnectionId = connectionId ?? pinView?.pin?.connectionId;
  const offered =
    accountsShown ||
    sessionOnProxy ||
    (pinView?.direct !== undefined && pinConnectionId !== undefined);
  useEffect(() => {
    if (offered && pinView !== null) setAccountsShown(true);
  }, [offered, pinView]);
  if (!offered)
    return nativeFallback === undefined ? null : <>{nativeFallback}</>;
  if (
    pinView !== null &&
    (pinView.unavailable === null ||
      pinView.pin !== null ||
      pinView.direct !== undefined) &&
    pinConnectionId !== undefined
  ) {
    return (
      <PinnableProxyAccounts
        rows={withPinCatalog(rows, pinView, {
          connectionId: pinConnectionId,
          byKey,
          harness,
        })}
        view={pinView}
        pinning={pinning}
        connectionId={pinConnectionId}
        lastUsed={currentConnectionId === undefined ? undefined : rows[0]?.name}
        nativeAccount={nativeIdentity}
        onSignIn={(): void => openSettings('harnesses')}
        nowMs={nowMs}
        expandedAccounts={expandedAccounts}
        toggleAccount={toggleAccount}
        section={{
          collapsed: sectionCollapsed,
          onToggle: toggleSection,
          onManage,
        }}
      />
    );
  }

  let rowsArePool = false;
  if (
    rows.length === 0 &&
    connectionId !== undefined &&
    accountProxyPoolNotice(status, harness) === null
  ) {
    for (const account of accountProxyAccountsForHarness(
      status?.accounts ?? [],
      harness,
    )) {
      const accountKey = accountProxyAccountKey(
        connectionId,
        account.authIndex,
      );
      rows.push({
        accountKey,
        provider: account.provider,
        name: proxyAccountName({
          accountKey,
          label: account.label,
          provider: account.provider,
        }),
        share: '',
        account,
      });
      rowsArePool = true;
    }
  }

  if (rows.length === 0) {
    const harnessLabel = accountProxyProviderLabel(harness);
    const notice = accountProxyPoolNotice(status, harness);
    const pool = accountProxyAccountsForHarness(
      status?.accounts ?? [],
      harness,
    );
    const only = notice === null && pool.length === 1 ? pool[0] : undefined;
    const detail =
      notice ??
      (only === undefined
        ? `One of ${String(pool.length)} ${harnessLabel} accounts serves this chat`
        : null);
    const summary = (
      <UsageIndicatorAccountSummary
        providerLabel={harnessLabel}
        plan={only ? accountProxyPlanLabel(only) : undefined}
        account={only?.label}
        status={poolStatus(detail, only, nowMs)}
        limits={summaryLimits(only)}
      />
    );
    return (
      <ProxyAccountsSection
        collapsed={sectionCollapsed}
        onToggle={toggleSection}
        onManage={onManage}
      >
        {summary}
      </ProxyAccountsSection>
    );
  }

  const shown = rows.slice(0, MAX_SHOWN_ACCOUNTS);
  const hidden = rows.length - shown.length;
  const moreNote =
    hidden > 0 ? (
      <p className="text-xs fg-tertiary">
        {rowsArePool
          ? hidden === 1
            ? '1 more account in the pool.'
            : `${String(hidden)} more accounts in the pool.`
          : hidden === 1
            ? '1 more account served this chat.'
            : `${String(hidden)} more accounts served this chat.`}
      </p>
    ) : null;
  const providerLabel = (row: ProxyUsageRow): string =>
    row.provider === undefined
      ? 'Account proxy'
      : accountProxyProviderLabel(row.provider);

  const folds = shown.length > 1;
  return (
    <ProxyAccountsSection
      collapsed={sectionCollapsed}
      onToggle={toggleSection}
      onManage={onManage}
    >
      <div className="flex flex-col gap-1">
        {shown.map((row) => {
          const backAt = restingUntil(row.account);
          return (
            <UsageIndicatorAccountSummary
              key={row.accountKey}
              providerLabel={providerLabel(row)}
              plan={
                row.account ? accountProxyPlanLabel(row.account) : undefined
              }
              account={row.name}
              status={cardStatus(row.account, nowMs)}
              limits={cardLimits(row.account, backAt)}
              detail={
                backAt === undefined
                  ? row.share
                  : `Back at ${accountProxyClock(backAt)}`
              }
              icon={providerMark(row.provider)}
              disclosure={
                folds
                  ? {
                      expanded: expandedAccounts[row.accountKey] === true,
                      onToggle: (): void => toggleAccount(row.accountKey),
                      leadLimitId: row.account
                        ? providerAccountUsageLeadWindowId(
                            projectAccountProxyUsageAccount(row.account),
                          )
                        : undefined,
                    }
                  : undefined
              }
            />
          );
        })}
        {moreNote}
      </div>
    </ProxyAccountsSection>
  );
}

function withPinCatalog(
  served: readonly ProxyUsageRow[],
  view: AccountProxyChatPinView,
  context: {
    readonly connectionId: string;
    readonly byKey: ReadonlyMap<string, AccountProxyAccount>;
    readonly harness: AccountProxyHarness;
  },
): ProxyUsageRow[] {
  const rows = [...served];
  const seen = new Set(rows.map((row) => row.accountKey));
  for (const option of view.options) {
    const accountKey = accountProxyAccountKey(
      context.connectionId,
      option.authIndex,
    );
    if (seen.has(accountKey)) continue;
    seen.add(accountKey);
    const account = context.byKey.get(accountKey);
    const provider = account?.provider ?? context.harness;
    rows.push({
      accountKey,
      provider,
      name: proxyAccountName({
        accountKey,
        label: account?.label ?? '',
        provider,
      }),
      share: 'Not used yet',
      account,
    });
  }
  const pin = view.pin;
  if (pin) {
    const accountKey = accountProxyAccountKey(pin.connectionId, pin.authIndex);
    if (!seen.has(accountKey)) {
      rows.push({
        accountKey,
        provider: pin.provider,
        name: proxyAccountName({
          accountKey,
          label: pin.label,
          provider: pin.provider,
        }),
        share: '',
        account: undefined,
      });
    }
  }
  return rows;
}

function pendingStatus(
  pending: AccountProxyPendingChatRoute,
  rows: readonly ProxyUsageRow[],
): UsageAccountRoutingPending {
  if (pending.kind === 'automatic') return { kind: 'automatic' };
  if (pending.kind === 'direct') return { kind: 'native-sign-in' };
  const key = accountProxyAccountKey(
    pending.pin.connectionId,
    pending.pin.authIndex,
  );
  return {
    kind: 'pin',
    account:
      rows.find((row) => row.accountKey === key)?.name ?? pending.pin.label,
  };
}

function PinnableProxyAccounts({
  rows,
  view,
  pinning,
  connectionId,
  lastUsed,
  nativeAccount,
  onSignIn,
  nowMs,
  expandedAccounts,
  toggleAccount,
  section,
}: {
  readonly rows: readonly ProxyUsageRow[];
  readonly view: AccountProxyChatPinView;
  readonly pinning: ProxyChatPinState;
  readonly connectionId: string;
  readonly lastUsed: string | undefined;
  readonly nativeAccount: string | undefined;
  readonly onSignIn: () => void;
  readonly nowMs: number;
  readonly expandedAccounts: Readonly<Record<string, boolean>>;
  readonly toggleAccount: (accountKey: string) => void;
  readonly section: {
    readonly collapsed: boolean;
    readonly onToggle: () => void;
    readonly onManage: () => void;
  };
}): JSX.Element {
  const pin = view.pin;
  const direct = view.direct;
  const pending = view.pending ?? null;
  const selectedPin =
    pending === null ? pin : pending.kind === 'pin' ? pending.pin : null;
  const nativeSelected =
    pending === null ? direct?.chosen === true : pending.kind === 'direct';
  const pinnedKey = selectedPin
    ? accountProxyAccountKey(selectedPin.connectionId, selectedPin.authIndex)
    : null;
  const effectiveKey = pin
    ? accountProxyAccountKey(pin.connectionId, pin.authIndex)
    : null;
  const options = new Map(
    view.options.map((option) => [
      accountProxyAccountKey(connectionId, option.authIndex),
      option,
    ]),
  );
  const pinnedRow = rows.find((row) => row.accountKey === effectiveKey);
  const folds = rows.length > 1;
  const appName = brandText.appName;
  return (
    <ProxyAccountsSection
      {...(direct ? { label: 'Accounts' } : {})}
      collapsed={section.collapsed}
      onToggle={section.onToggle}
      onManage={section.onManage}
    >
      <UsageAccountRoutingChoice
        automatic={selectedPin === null && !nativeSelected}
        busy={pinning.busy}
        {...(direct
          ? {
              description: ACCOUNT_PROXY_AUTOMATIC_DEFAULT,
            }
          : {})}
        onChooseAutomatic={(): void => pinning.choose(null)}
      />
      {direct && (
        <UsageAccountNativeSignInChoice
          chosen={nativeSelected}
          busy={pinning.busy}
          {...(nativeAccount && direct.blocker !== 'signed-out'
            ? { account: nativeAccount }
            : {})}
          {...(direct.message ? { blockedReason: direct.message } : {})}
          {...(direct.blocker === 'signed-out'
            ? { fix: { label: 'Log in to Claude', onClick: onSignIn } }
            : {})}
          onChoose={pinning.chooseNativeSignIn}
        />
      )}
      {direct && (
        <UsageAccountProxyGroupLabel
          label={ACCOUNT_PROXY_SETTINGS_TITLE}
          appName={appName}
        />
      )}
      <div
        className="flex flex-col gap-1"
        data-testid="usage-indicator-pin-accounts"
      >
        {rows.map((row) => {
          const backAt = restingUntil(row.account);
          const pinned = row.accountKey === pinnedKey;
          const option = options.get(row.accountKey);
          const authIndex = authIndexOf(row.accountKey, connectionId);
          const cardPin: UsageIndicatorAccountPin | undefined =
            pinned ||
            row.accountKey === effectiveKey ||
            (option !== undefined && authIndex !== undefined)
              ? {
                  pinned,
                  busy: pinning.busy,
                  onToggle: (): void =>
                    pinning.choose(pinned ? null : (authIndex ?? null)),
                  ...(!pinned && option?.message
                    ? { unavailableReason: option.message }
                    : {}),
                  ...(row.accountKey === effectiveKey
                    ? { problem: pinProblemNotice(view) }
                    : {}),
                }
              : undefined;
          return (
            <UsageIndicatorAccountSummary
              key={row.accountKey}
              providerLabel={
                row.provider === undefined
                  ? 'Account proxy'
                  : accountProxyProviderLabel(row.provider)
              }
              plan={
                row.account ? accountProxyPlanLabel(row.account) : undefined
              }
              account={row.name}
              status={cardStatus(row.account, nowMs)}
              limits={cardLimits(row.account, backAt)}
              detail={
                backAt === undefined
                  ? row.share
                  : `Back at ${accountProxyClock(backAt)}`
              }
              icon={providerMark(row.provider)}
              {...(cardPin ? { pin: cardPin } : {})}
              disclosure={
                folds
                  ? {
                      expanded: expandedAccounts[row.accountKey] === true,
                      onToggle: (): void => toggleAccount(row.accountKey),
                      leadLimitId: row.account
                        ? providerAccountUsageLeadWindowId(
                            projectAccountProxyUsageAccount(row.account),
                          )
                        : undefined,
                    }
                  : undefined
              }
            />
          );
        })}
      </div>
      <UsageAccountRoutingStatus
        {...(pin ? { pinnedAccount: pinnedRow?.name ?? pin.label } : {})}
        nativeSignIn={direct?.chosen === true}
        {...(pending ? { pending: pendingStatus(pending, rows) } : {})}
        {...(lastUsed !== undefined ? { lastUsedAccount: lastUsed } : {})}
        {...(pinning.error ? { error: pinning.error } : {})}
      />
      {direct && (
        <UsageAccountConnectorNote
          nativeSignIn={nativeSelected}
          {...(nativeAccount && direct.blocker !== 'signed-out'
            ? { account: nativeAccount }
            : {})}
          appName={appName}
        />
      )}
    </ProxyAccountsSection>
  );
}
