/* eslint-disable react-refresh/only-export-components -- also exports `computeRelevantAccountSnapshots`, which the account change modal reuses */
import { type JSX, useEffect, useMemo, useState } from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type {
  AgentProviderType,
  RetainedAccountUsageSnapshot,
} from '@canopy/desktop-shared/types';
import {
  computeAccountKey,
  snapshotHasFutureReset,
} from '@canopy/desktop-shared/lib/account-usage-snapshots';
import {
  Button,
  SettingsSelect,
  UsageRowList,
  UsageWindowRow,
} from '@canopy/ui-shared/components';
import { capitalizeFirstLetter } from '@canopy/ui-shared/lib';
import { buildSubCards } from './usage-sub-cards';
import { ChevronRightMediumIcon as AppCatalogChevronRightMediumIcon } from '@canopy/ui-shared/icons/AppIcons';

interface OtherAccountSnapshotsProps {
  provider: AgentProviderType;
  activeEmail: string | undefined;
  activeSubscriptionLabel: string | undefined;
  snapshots: RetainedAccountUsageSnapshot[];
  nowMs: number;
}

export function computeRelevantAccountSnapshots(
  provider: AgentProviderType,
  activeEmail: string | undefined,
  activeSubscriptionLabel: string | undefined,
  snapshots: RetainedAccountUsageSnapshot[],
  nowMs: number,
): RetainedAccountUsageSnapshot[] {
  const activeAccountKey = computeAccountKey(
    provider,
    activeEmail,
    activeSubscriptionLabel,
  );
  if (activeAccountKey === null) {
    return [];
  }
  return snapshots
    .filter((snapshot) => snapshot.provider === provider)
    .filter((snapshot) => snapshot.accountKey !== activeAccountKey)
    .filter((snapshot) => snapshotHasFutureReset(snapshot.rateLimits, nowMs));
}

function accountTypeLabel(snapshot: RetainedAccountUsageSnapshot): string {
  return snapshot.subscriptionLabel ?? 'Account';
}

function accountEmailLabel(snapshot: RetainedAccountUsageSnapshot): string {
  return snapshot.accountEmail ?? snapshot.accountKey;
}

function accountOptionLabel(snapshot: RetainedAccountUsageSnapshot): string {
  const type = accountTypeLabel(snapshot);
  return snapshot.accountEmail ? `${type} · ${snapshot.accountEmail}` : type;
}

interface OtherAccountSnapshotsPanelProps {
  provider: AgentProviderType;
  snapshots: RetainedAccountUsageSnapshot[];
  nowMs: number;
  className?: string;
}

export function OtherAccountSnapshotsPanel({
  provider,
  snapshots,
  nowMs,
  className = '',
}: OtherAccountSnapshotsPanelProps): JSX.Element | null {
  const [selectedAccountKey, setSelectedAccountKey] = useState<string | null>(
    () => snapshots[0]?.accountKey ?? null,
  );

  useEffect(() => {
    if (
      snapshots.length > 0 &&
      !snapshots.some((snapshot) => snapshot.accountKey === selectedAccountKey)
    ) {
      setSelectedAccountKey(snapshots[0].accountKey);
    }
  }, [selectedAccountKey, snapshots]);

  if (snapshots.length === 0) {
    return null;
  }

  const selected =
    snapshots.find((snapshot) => snapshot.accountKey === selectedAccountKey) ??
    snapshots[0];
  const cards = buildSubCards(provider, selected.rateLimits);
  const capturedLabel = new Date(selected.capturedAt).toLocaleString();

  return (
    <div className={`flex flex-col gap-3 ${className}`}>
      <p className="text-xs fg-secondary">
        Usage snapshots collected from recently used accounts where reset
        windows are still relevant.
      </p>

      {snapshots.length > 1 ? (
        <SettingsSelect
          width="fill"
          aria-label="Select account snapshot"
          data-testid={`other-account-select-${provider}`}
          options={snapshots.map((snapshot, index) => ({
            value: String(index),
            label: accountOptionLabel(snapshot),
          }))}
          value={String(snapshots.indexOf(selected))}
          onValueChange={(value) => {
            const chosen = snapshots[Number(value)];
            if (chosen) setSelectedAccountKey(chosen.accountKey);
          }}
          replayPrivacy={{ blockClassName: POSTHOG_REPLAY_BLOCK_CLASS }}
        />
      ) : (
        <div
          data-testid={`other-account-single-${provider}`}
          className="min-w-0"
        >
          <div className="truncate text-xs font-medium fg-primary">
            {capitalizeFirstLetter(accountTypeLabel(selected))}
          </div>
          <div
            className={`truncate text-2xs fg-secondary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
          >
            {accountEmailLabel(selected)}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <UsageRowList>
          {cards.map((card) => (
            <UsageWindowRow
              key={`${selected.accountKey}-${card.key}`}
              window={card}
              nowMs={nowMs}
            />
          ))}
        </UsageRowList>
        <p className="px-0.5 text-xs fg-tertiary">Collected {capturedLabel}</p>
      </div>
    </div>
  );
}

export function OtherAccountSnapshots({
  provider,
  activeEmail,
  activeSubscriptionLabel,
  snapshots,
  nowMs,
}: OtherAccountSnapshotsProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);

  const relevant = useMemo(
    () =>
      computeRelevantAccountSnapshots(
        provider,
        activeEmail,
        activeSubscriptionLabel,
        snapshots,
        nowMs,
      ),
    [provider, activeEmail, activeSubscriptionLabel, snapshots, nowMs],
  );

  if (relevant.length === 0) {
    return null;
  }

  return (
    <div className="pt-1.5 flex flex-col items-start gap-1.5">
      <Button
        variant="ghost"
        size="compact"
        onClick={(): void => setExpanded((value) => !value)}
        data-testid={`other-account-snapshots-toggle-${provider}`}
        aria-expanded={expanded}
      >
        <AppCatalogChevronRightMediumIcon
          size={14}
          className={`shrink-0 transition-transform motion-reduce:transition-none ${
            expanded ? 'rotate-90' : ''
          }`}
          aria-hidden="true"
        />
        <span>Other account snapshots</span>
      </Button>

      {expanded && (
        <OtherAccountSnapshotsPanel
          provider={provider}
          snapshots={relevant}
          nowMs={nowMs}
          className="w-full"
        />
      )}
    </div>
  );
}
