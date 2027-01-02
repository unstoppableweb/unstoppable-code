import { useCallback } from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import type {
  HarnessCompatibilityHarness,
  HarnessInstallItemRef,
  ItemHarnessCompanionOutcome,
  ItemHarnessInstalls,
  PluginStandInCandidate,
} from '@canopy/protocol/plugins';
import { pluginHarnessLabel } from '@canopy/plugin-interop/harness-support';
import { harnessSetUpReason } from '@canopy/ui-shared/lib/plugin-companions';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import {
  conclusivelyNotSetUp,
  useSettledSetUpHarnesses,
} from './useSetUpHarnesses';

export type ItemHarnessInstallOutcome =
  | { readonly kind: 'skipped' }
  | {
      readonly kind: 'recorded';
      readonly record: ItemHarnessInstalls | null;
      readonly companionOutcomes: readonly ItemHarnessCompanionOutcome[];
      readonly notSetUp: readonly HarnessCompatibilityHarness[];
    }
  | { readonly kind: 'failed'; readonly message: string };

export function useItemHarnessInstall(): (
  item: HarnessInstallItemRef,
  standIn?: PluginStandInCandidate,
) => Promise<ItemHarnessInstallOutcome> {
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const settledHarnesses = useSettledSetUpHarnesses(discoveryEnabled);
  return useCallback(
    async (
      item: HarnessInstallItemRef,
      standIn?: PluginStandInCandidate,
    ): Promise<ItemHarnessInstallOutcome> => {
      if (!discoveryEnabled || window.plugins.installForHarnesses === undefined)
        return { kind: 'skipped' };
      try {
        const { harnesses, pendingHarnesses } = await settledHarnesses();
        const readNotSetUp = conclusivelyNotSetUp(harnesses, pendingHarnesses);
        const reply = await window.plugins.installForHarnesses({
          item,
          harnesses,
          ...(pendingHarnesses.length > 0 ? { pendingHarnesses } : {}),
          ...(standIn !== undefined ? { standIn } : {}),
        });
        if (reply === null)
          return {
            kind: 'recorded',
            record: null,
            companionOutcomes: [],
            notSetUp: readNotSetUp,
          };
        const { companionOutcomes = [], ...record } = reply;
        const notSetUp = readNotSetUp.filter(
          (harness) => record.harnesses[harness] === undefined,
        );
        return { kind: 'recorded', record, companionOutcomes, notSetUp };
      } catch (cause) {
        const reason = toAppError(cause)?.detail.message.trim();
        return {
          kind: 'failed',
          message: `Added. Couldn't install it for every harness${reason ? `: ${reason}` : '.'}`,
        };
      }
    },
    [discoveryEnabled, settledHarnesses],
  );
}

function harnessList(outcomes: readonly ItemHarnessCompanionOutcome[]): string {
  return harnessNames(outcomes.flatMap(({ companion }) => companion.harnesses));
}

function harnessNames(
  harnesses: readonly HarnessCompatibilityHarness[],
): string {
  const names = [...new Set(harnesses.map(pluginHarnessLabel))];
  return names.length <= 1
    ? (names[0] ?? 'another harness')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function companionOutcomeNotice(
  outcomes: readonly ItemHarnessCompanionOutcome[],
  promised: readonly HarnessCompatibilityHarness[] = [],
  notSetUp: readonly HarnessCompatibilityHarness[] = [],
): { readonly text: string; readonly failed: boolean } | undefined {
  const of = (
    code: ItemHarnessCompanionOutcome['outcome'],
  ): ItemHarnessCompanionOutcome[] =>
    outcomes.filter((entry) => entry.outcome === code);
  const added = of('added');
  const kept = of('kept');
  const failed = of('failed');
  const covered = new Set(
    outcomes.flatMap(({ companion }) => companion.harnesses),
  );
  const uncovered = promised.filter((harness) => !covered.has(harness));
  const setUpFirst = uncovered.filter((harness) => notSetUp.includes(harness));
  const unadded = [
    ...failed.flatMap(({ companion }) => companion.harnesses),
    ...uncovered.filter((harness) => !notSetUp.includes(harness)),
  ];
  const sentences = [
    ...(added.length > 0
      ? [`Also added the version for ${harnessList(added)}.`]
      : []),
    ...(kept.length > 0
      ? [`The version for ${harnessList(kept)} was already installed.`]
      : []),
    ...(unadded.length > 0
      ? [
          `Couldn't add the version for ${harnessNames(unadded)}. Use Add on its Works with row to try again.`,
        ]
      : []),
    ...setUpFirst.map((harness) =>
      harnessSetUpReason(harness, pluginHarnessLabel(harness)),
    ),
  ];
  return sentences.length === 0
    ? undefined
    : {
        text: sentences.join(' '),
        failed: unadded.length > 0,
      };
}
