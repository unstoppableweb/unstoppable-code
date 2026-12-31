import { useCallback, useEffect, useState } from 'react';
import { subtractPluginSelections } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  countPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { createEmptySelections } from '@/lib/pluginSelections';

export const REMOVE_FROM_NEW_CHATS_LABEL = 'Also remove from new chats';
export const REMOVE_FROM_NEW_CHATS_DESCRIPTION =
  'New Workflow Assistant chats start with what you removed.';

const shared = (
  one: ChatTabPluginSelections,
  other: ChatTabPluginSelections,
): ChatTabPluginSelections =>
  subtractPluginSelections(one, subtractPluginSelections(one, other));

export interface NewWorkflowChatPicks {
  readonly alsoRemove: boolean;
  readonly setAlsoRemove: (next: boolean) => void;
  readonly noteMissing: (missing: ChatTabPluginSelections) => void;
  readonly offered: (chosen: ChatTabPluginSelections) => boolean;
  readonly saveBefore: (chosen: ChatTabPluginSelections) => Promise<void>;
}

export function useNewWorkflowChatPicks(
  enabled: boolean,
): NewWorkflowChatPicks {
  const [defaults, setDefaults] = useState<ChatTabPluginSelections>();
  const [missing, setMissing] = useState<ChatTabPluginSelections>();
  const [alsoRemove, setAlsoRemove] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let left = false;
    void window.api.loadPreferences().then(
      (read) => {
        if (!left) setDefaults(read.pipelineEditorPluginSelections);
      },
      () => undefined,
    );
    return (): void => {
      left = true;
    };
  }, [enabled]);
  const noteMissing = useCallback((next: ChatTabPluginSelections): void => {
    setMissing((seen) =>
      countPluginSelections(next) >
      countPluginSelections(seen ?? createEmptySelections())
        ? next
        : seen,
    );
  }, []);
  const removed = (
    chosen: ChatTabPluginSelections,
    from: ChatTabPluginSelections | undefined,
  ): ChatTabPluginSelections =>
    missing && from
      ? shared(
          normalizePluginSelections(from),
          subtractPluginSelections(missing, normalizePluginSelections(chosen)),
        )
      : createEmptySelections();
  const offered = (chosen: ChatTabPluginSelections): boolean =>
    countPluginSelections(removed(chosen, defaults)) > 0;
  return {
    alsoRemove,
    setAlsoRemove,
    noteMissing,
    offered,
    saveBefore: async (chosen) => {
      if (!alsoRemove || !offered(chosen)) return;
      const latest = (await window.api.loadPreferences())
        .pipelineEditorPluginSelections;
      if (!latest) return;
      await window.api.savePreferences({
        pipelineEditorPluginSelections: subtractPluginSelections(
          latest,
          removed(chosen, latest),
        ),
      });
    },
  };
}
