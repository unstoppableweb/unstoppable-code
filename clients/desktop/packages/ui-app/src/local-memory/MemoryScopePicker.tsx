'use client';

import { useEffect, useState, type JSX } from 'react';
import type { LocalMemoryClient } from '@canopy/app-core/local-memory';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { SettingsSelect } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  MemoryScopeBot,
  MemoryScopeChoices,
} from './memory-scope-choices';

/**
 * What the host says about the Bots whose memory the Memory panel lists.
 * `listed`: the memory client's `listBotScopes` (`core.memory.scopes.list`),
 * the one source of that list, named and ordered by the host's Bot
 * registry. `none`: the host lists no Bots: no `client` (the caller needs
 * none), a client without `listBotScopes` (the web), no `bots` client, Bots
 * off in Labs, or a failed registry read. `unavailable`: the scope list
 * itself could not be read, with the registry's live rows when it read, so
 * a caller can tell this apart from Bots off instead of showing no Bot
 * memory. Both are read again on the registry's change events (Bots turned
 * on or off in Labs, the window shown again). Rows are names only; main
 * checks each Bot again before it reads any memory.
 */
export type MemoryScopeBotsState =
  | { readonly status: 'listed'; readonly bots: readonly MemoryScopeBot[] }
  | { readonly status: 'none' }
  | {
      readonly status: 'unavailable';
      readonly registry: readonly MemoryScopeBot[];
    };

const NO_SCOPE_BOTS: MemoryScopeBotsState = { status: 'none' };

export function useMemoryScopeBotsState(
  client: LocalMemoryClient | null,
): MemoryScopeBotsState {
  const bots = useOptionalCanopyClient()?.bots;
  const [state, setState] = useState<MemoryScopeBotsState>(NO_SCOPE_BOTS);
  useEffect(() => {
    const listBotScopes = client?.listBotScopes?.bind(client);
    if (!bots || !listBotScopes) {
      setState(NO_SCOPE_BOTS);
      return undefined;
    }
    let live = true;
    let generation = 0;
    const read = (): void => {
      generation += 1;
      const current = generation;
      void Promise.allSettled([bots.list(), listBotScopes()]).then(
        ([snapshot, botIds]) => {
          if (!live || current !== generation) return;
          const registry =
            snapshot.status === 'fulfilled' && snapshot.value.status === 'ready'
              ? snapshot.value.bots
              : null;
          if (botIds.status === 'rejected') {
            setState({
              status: 'unavailable',
              registry: (registry ?? []).filter((bot) => !bot.deletedAt),
            });
            return;
          }
          if (registry === null || botIds.value.length === 0) {
            setState(NO_SCOPE_BOTS);
            return;
          }
          const listed = new Set<string>(botIds.value);
          setState({
            status: 'listed',
            bots: registry.filter((bot) => listed.has(bot.botId)),
          });
        },
      );
    };
    read();
    const unsubscribe = bots.subscribe(read);
    return (): void => {
      live = false;
      unsubscribe();
    };
  }, [bots, client]);
  return state;
}

/**
 * The live Bots whose memory the Memory panel lists, from
 * {@link useMemoryScopeBotsState}; `null` unless the host listed them.
 */
export function useMemoryScopeBots(
  client: LocalMemoryClient | null,
): readonly MemoryScopeBot[] | null {
  const state = useMemoryScopeBotsState(client);
  return state.status === 'listed' ? state.bots : null;
}

export interface MemoryScopePickerProps {
  readonly choices: MemoryScopeChoices;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  /** The person's own row, such as "Your memories". */
  readonly userLabel: string;
}

/**
 * Chooses whose memories the Memory panel shows: the person's own, or one
 * Bot's under a Bots heading. Renders nothing while there is no Bot to list,
 * so the panel looks as it did before Bots.
 */
export function MemoryScopePicker({
  choices,
  value,
  onValueChange,
  userLabel,
}: MemoryScopePickerProps): JSX.Element | null {
  if (choices.bots.length === 0) return null;
  return (
    <SettingsSelect
      aria-label="Show memories for"
      data-testid="memory-scope-picker"
      width="field"
      value={value}
      onValueChange={onValueChange}
      // Bot names are user-authored titles.
      replayPrivacy={{ maskClassName: REPLAY_MASK_CLASS }}
      options={[
        {
          value: choices.user.value,
          label: userLabel,
          testId: 'memory-scope-option-user',
        },
        {
          label: 'Bots',
          options: choices.bots.map((choice, index) => ({
            value: choice.value,
            label: choice.panelScope.label,
            testId: `memory-scope-option-bot-${index}`,
          })),
        },
      ]}
    />
  );
}
