import { mayHaveSavedPreferences } from '@canopy/core-runtime/node/preferences';
import { normalizePluginSelectionTombstones } from '@canopy/core-runtime/node/workspace/plugin-selection-tombstones';
import {
  createDaemonClaudeLoginChecks,
  type DaemonClaudeTurnCustodyDeps,
} from './agent-self-custody-claude';
import {
  isNoAppRefusal,
  type NoAppAnswerer,
  type NoAppPayer,
  type NoAppRefusal,
  type NoAppWork,
} from './no-app-answers';
import { readSavedPluginDefaults, serviceShellRefusal } from './no-app-setup';
import { serviceLastOwnerFileOf } from './service-last-owner';

export async function serviceNeverHadApp({
  dataRoot,
  secureDataRoot,
}: {
  readonly dataRoot: string;
  readonly secureDataRoot: string;
}): Promise<boolean> {
  const lastApp = await serviceLastOwnerFileOf(secureDataRoot)?.read();
  return (
    lastApp !== undefined &&
    serviceShellRefusal(lastApp) === undefined &&
    !(await mayHaveSavedPreferences(dataRoot))
  );
}

export interface DaemonAgentAnswers {
  readonly answerer: Pick<NoAppAnswerer, 'confirm' | 'decide'>;
  readonly readPayer: (
    work: NoAppWork,
    signal: AbortSignal,
  ) => Promise<NoAppPayer | NoAppRefusal>;
  readonly requireLoginFile: (signal: AbortSignal) => Promise<string>;
}

export function createDaemonAgentAnswers({
  custody,
  noApp,
}: {
  readonly custody: DaemonClaudeTurnCustodyDeps;
  readonly noApp: NoAppAnswerer;
}): DaemonAgentAnswers {
  const checks = createDaemonClaudeLoginChecks(custody);
  const withoutDefaults = async (work: NoAppWork): Promise<NoAppWork> => {
    const saved = await readSavedPluginDefaults(custody.dataRoot).catch(
      () => undefined,
    );
    const turnedOff = normalizePluginSelectionTombstones(
      saved?.globalPluginSelections,
    );
    return {
      ...work,
      inheritsProjectDefaults: false,
      ...(turnedOff && { turnedOff }),
    };
  };
  const decide: NoAppAnswerer['decide'] = async (work, signal) =>
    noApp.decide(await withoutDefaults(work), signal);
  return {
    answerer: {
      decide,
      confirm: async (decision, work, signal) =>
        noApp.confirm(decision, await withoutDefaults(work), signal),
    },
    async readPayer(work, signal) {
      const outcome = await decide(work, signal);
      return isNoAppRefusal(outcome) ? outcome : outcome.decision.payer;
    },
    requireLoginFile: (signal) => checks.requireLoginFile(signal),
  };
}
