import { useCallback, useMemo } from 'react';
import {
  useComposerMenu as useSharedComposerMenu,
  type ComposerMenuController as SharedComposerMenuController,
} from '@canopy/ui-rich/editor';
import type { ChatEditor } from '@canopy/ui-rich/types';
import { buildFileReferenceDisplayPath } from '@/lib/fileMentionSearch';
import {
  PLUGIN_MENTION_KIND,
  buildPluginMentionAbsolutePath,
  type PluginMentionRef,
} from '@canopy/desktop-shared/lib/plugin-mention';

export interface ComposerMenuController extends SharedComposerMenuController {
  insertPlugin: (plugin: PluginMentionRef & { label: string }) => void;
}

export function useComposerMenu(
  editor: ChatEditor,
  options: {
    enabled: boolean;
    at?: boolean;
    dollar: boolean;
    scopeKey: string;
    onChange: () => void;
  },
): ComposerMenuController {
  const controller = useSharedComposerMenu(editor, {
    ...options,
    buildFileDisplayPath: buildFileReferenceDisplayPath,
  });
  const { insertPill } = controller;
  const insertPlugin = useCallback(
    (plugin: PluginMentionRef & { label: string }): void =>
      insertPill({
        displayPath: plugin.label,
        absolutePath: buildPluginMentionAbsolutePath(plugin),
        kind: PLUGIN_MENTION_KIND,
      }),
    [insertPill],
  );
  return useMemo(
    (): ComposerMenuController => ({ ...controller, insertPlugin }),
    [controller, insertPlugin],
  );
}
