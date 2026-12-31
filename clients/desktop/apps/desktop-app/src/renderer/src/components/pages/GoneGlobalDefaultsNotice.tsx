import { useMemo, useState, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { subtractPluginSelections } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  countPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  ErrorBanner,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { extractIpcErrorMessage } from '@/lib/errors';
import { listedPickKeys, type ReadPickLists } from '@/lib/listedPickKeys';
import { useGlobalPluginDefaultsStore } from '@/stores/globalPluginDefaultsStore';
import { missingPicks } from '../shared/missingPicks';

export type ListedDefaults = Pick<
  ReadPickLists,
  'marketplaces' | 'servers' | 'accountsRead'
>;

const NO_KEYS: ReadonlySet<string> = new Set();

function goneDefaults(
  saved: ChatTabPluginSelections,
  listed: ListedDefaults,
): { selections: ChatTabPluginSelections; names: string[] } {
  const { gone } = missingPicks(
    normalizePluginSelections(saved),
    listedPickKeys(listed),
    NO_KEYS,
  );
  const servers = gone.mcpServerRefs.length;
  return {
    selections: { collectionIds: [], skillRefs: [], ...gone },
    names: [
      ...gone.pluginRefs.map(({ pluginName }) => pluginName),
      ...(servers > 0
        ? [
            servers === 1
              ? 'a deleted MCP server'
              : `${String(servers)} deleted MCP servers`,
          ]
        : []),
    ],
  };
}

export function GoneGlobalDefaultsNotice({
  listed,
}: {
  readonly listed: ListedDefaults | undefined;
}): JSX.Element | null {
  const saved = useGlobalPluginDefaultsStore((state) => state.selections);
  const hydrated = useGlobalPluginDefaultsStore((state) => state.hydrated);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gone = useMemo(
    () => (hydrated && listed ? goneDefaults(saved, listed) : undefined),
    [hydrated, listed, saved],
  );
  const count = gone ? countPluginSelections(gone.selections) : 0;
  if (!gone || count === 0) return null;

  const remove = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const preferences = await window.api.loadPreferences();
      if (preferences.__error || !preferences.globalPluginSelections)
        throw new Error("Your settings couldn't be read. Try again.");
      await window.api.savePreferences({
        globalPluginSelections: subtractPluginSelections(
          preferences.globalPluginSelections,
          gone.selections,
        ),
      });
      await useGlobalPluginDefaultsStore
        .getState()
        .hydrate(await window.api.loadPreferences());
    } catch (failure) {
      reportClientAppError(failure);
      setError(extractIpcErrorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <Notice
        intent="attention"
        title={
          count === 1
            ? 'A global default was not found'
            : `${String(count)} global defaults were not found`
        }
        data-testid="gone-global-defaults"
        actions={
          <NoticeButton busy={busy} onClick={() => void remove()}>
            {count === 1 ? 'Remove' : 'Remove all'}
          </NoticeButton>
        }
      >
        Still turned on for every chat:{' '}
        <span className={REPLAY_BLOCK_CLASS}>{gone.names.join(', ')}</span>.
        Removing {count === 1 ? 'it' : 'them'} only changes your global
        defaults.
      </Notice>
      <ErrorBanner
        className=""
        errorSource="gone-global-defaults"
        error={error}
        errorRecordingDisabled
      />
    </div>
  );
}
