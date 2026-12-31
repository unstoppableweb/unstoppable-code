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
  readonly userLabel: string;
}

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
