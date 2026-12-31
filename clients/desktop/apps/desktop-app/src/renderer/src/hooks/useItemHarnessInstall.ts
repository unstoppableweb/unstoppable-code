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

/** What one Add for every harness did, for the caller to show. */
export type ItemHarnessInstallOutcome =
  | { readonly kind: 'skipped' }
  | {
      readonly kind: 'recorded';
      readonly record: ItemHarnessInstalls | null;
      /** What became of each native copy the Add selected (CAN-9832). */
      readonly companionOutcomes: readonly ItemHarnessCompanionOutcome[];
      /**
       * The harnesses explicitly not set up (CAN-9849): Claude Code or Codex
       * the renderer read conclusively not set up when this Add was sent,
       * and main's record doesn't hold either.
       */
      readonly notSetUp: readonly HarnessCompatibilityHarness[];
    }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * One Add for every harness, for plugins and skills (CAN-6816): after the
 * plugin or skill is installed as before, records what each set-up harness
 * loads from it; main also installs the native copies for harnesses it
 * can't serve. New Customize only; with the experiment off, or on a host
 * without the channel, it does nothing and Add is unchanged.
 */
export function useItemHarnessInstall(): (
  item: HarnessInstallItemRef,
  /**
   * The publisher's MCP server for a plugin's ChatGPT app (CAN-6818): main
   * installs it on the harnesses where the app doesn't run.
   */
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
        // An empty list still asks: main adds the harnesses it can confirm.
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
        // The outcomes belong to this Add's reply only: the record that
        // joins the caches never carries them.
        const { companionOutcomes = [], ...record } = reply;
        // A harness main's record holds, main confirmed set up itself.
        const notSetUp = readNotSetUp.filter(
          (harness) => record.harnesses[harness] === undefined,
        );
        return { kind: 'recorded', record, companionOutcomes, notSetUp };
      } catch (cause) {
        // The item is installed and every harness that loads it still can;
        // only the per-harness record is missing, so Add carries on.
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

/**
 * What an Add tells the person about the native copies it selected
 * (CAN-9832): fixed copy from each outcome's code and harness names only,
 * never a raw error. `failed` asks for attention.
 *
 * A harness the page promised a copy for (`promised`, CAN-9849) that no
 * outcome covers got nothing. Only an explicit not-set-up answer
 * (`notSetUp`) says what to set up; any other cause is unknown (a read
 * still loading, a catalog that changed, an uninstall that raced the Add),
 * so it reads as couldn't add.
 */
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
