'use client';

import type { JSX } from 'react';
import { EmptyStateRow } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
  SettingsCardSwitch,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT,
  CapabilitySetupSuggestedBotItemSchema,
  type CapabilitySetupSuggestedBotItem,
  type CapabilitySetupSuggestedBotRef,
} from '@canopy/protocol/canopy-core';

export interface SuggestedBotRow {
  readonly key: string;
  readonly ref: CapabilitySetupSuggestedBotRef;
  readonly name: string;
  readonly description: string | null;
  readonly suggested: boolean;
}

export function suggestedBotItems(
  entries: readonly unknown[] | undefined,
): CapabilitySetupSuggestedBotItem[] {
  return (entries ?? []).flatMap((entry) => {
    const parsed = CapabilitySetupSuggestedBotItemSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function suggestedBotRows(block: {
  readonly items: readonly unknown[];
  readonly candidates: readonly unknown[];
}): SuggestedBotRow[] {
  const items = suggestedBotItems(block.items);
  const on = new Set(items.map((item) => item.ref.botId));
  return [
    ...items,
    ...suggestedBotItems(block.candidates).filter(
      (item) => !on.has(item.ref.botId),
    ),
  ].map((item) => ({
    key: `suggested-bot:${item.ref.botId}`,
    ref: item.ref,
    name: item.name,
    description: item.description,
    suggested: on.has(item.ref.botId),
  }));
}

export function suggestedBotsWith(
  entries: readonly unknown[],
  ref: CapabilitySetupSuggestedBotRef,
  on: boolean,
): CapabilitySetupSuggestedBotRef[] {
  const kept = suggestedBotItems(entries)
    .map((item) => item.ref)
    .filter((item) => item.botId !== ref.botId);
  return on ? [...kept, ref] : kept;
}

export function SuggestedBotsCard({
  organizationName,
  rows,
  disabled,
  pendingKey,
  onToggle,
}: {
  organizationName: string;
  rows: readonly SuggestedBotRow[];
  disabled: boolean;
  pendingKey: string | null;
  onToggle: (row: SuggestedBotRow, on: boolean) => void;
}): JSX.Element {
  const full =
    rows.filter((row) => row.suggested).length >=
    CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT;
  return (
    <SettingsCard
      title="Suggested Bots"
      subtitle="Members see a suggested Bot in their Bots list and choose whether to turn it on. Nothing is added for them."
      testId="organization-project-defaults-suggested-bots"
    >
      {rows.length === 0 ? (
        <EmptyStateRow
          title="No Bots are shared with this organization yet."
          testId="organization-project-defaults-suggested-bots-empty"
        />
      ) : (
        rows.map((row, index) => (
          <div
            key={row.key}
            className={SETTINGS_CARD_ROW_CLASS}
            data-testid={`organization-suggested-bot-row-${index}`}
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <p
                className={`truncate text-s font-medium fg-primary ${REPLAY_MASK_CLASS}`}
              >
                {row.name}
              </p>
              {row.description !== null && (
                <p
                  className={`line-clamp-2 text-xs text-pretty fg-secondary ${REPLAY_MASK_CLASS}`}
                >
                  {row.description}
                </p>
              )}
              <p className="text-xs text-pretty fg-tertiary">
                Suggest to everyone in {organizationName}
              </p>
            </div>
            <span className={`flex shrink-0 ${REPLAY_MASK_CLASS}`}>
              <SettingsCardSwitch
                checked={row.suggested}
                disabled={disabled || (full && !row.suggested)}
                busy={pendingKey === row.key}
                label={`Suggest to everyone in ${organizationName}: ${row.name}`}
                onChange={(on) => onToggle(row, on)}
                dataTestId={`organization-suggested-bot-toggle-${index}`}
              />
            </span>
          </div>
        ))
      )}
    </SettingsCard>
  );
}
