'use client';

import { useEffect, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { SettingsSelect } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  MemoryScopeBot,
  MemoryScopeChoices,
} from './memory-scope-choices';

/**
 * The live Bots whose memory the scope picker lists, read from the host's
 * Bot registry client and read again on its change events (Bots turned on
 * or off in Labs, the window shown again). `null` while the host lists no
 * Bots: no `bots` client, Bots off in Labs, or a failed read. Rows are names
 * only; main checks each Bot again before it reads any memory.
 */
export function useMemoryScopeBots(): readonly MemoryScopeBot[] | null {
  const bots = useOptionalCanopyClient()?.bots;
  const [records, setRecords] = useState<readonly MemoryScopeBot[] | null>(
    null,
  );
  useEffect(() => {
    if (!bots) {
      setRecords(null);
      return undefined;
    }
    let live = true;
    let generation = 0;
    const read = (): void => {
      generation += 1;
      const current = generation;
      void bots.list().then(
        (snapshot) => {
          if (!live || current !== generation) return;
          setRecords(snapshot.status === 'ready' ? snapshot.bots : null);
        },
        () => {
          if (live && current === generation) setRecords(null);
        },
      );
    };
    read();
    const unsubscribe = bots.subscribe(read);
    return (): void => {
      live = false;
      unsubscribe();
    };
  }, [bots]);
  return records;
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
