import { useEffect, useState, type JSX, type RefObject } from 'react';
import { RemoteControlPluginsPicker } from '@canopy/ui-app';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import { brandText } from '@/lib/brand';
import { useChatStore } from '@/stores/chatStore';
import {
  readPairedComputerChatPluginSelections,
  readPairedComputerPluginCatalog,
} from '@/stores/chat/paired-computer';
import {
  selectionSaveSettled,
  trackSelectionSave,
} from '@/stores/chat/web-core/selection-saves';

const NO_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

interface PairedPluginsRead {
  readonly catalog: RemoteControlPluginCatalog;
  readonly selections: RemoteControlChatTabPluginSelections;
}

/**
 * A paired computer's chat's skills, plugins and MCP servers in the main
 * window (CAN-8379): the shared picker web Remote Control mounts, over that
 * computer's own catalog. Its ids are that computer's and go back only to
 * it, in the chat's plugin patch; nothing here reads or writes this
 * computer's plugins.
 *
 * The draft starts from the chat's selection as that computer saved it, read
 * at each open; until that read succeeds the picker offers no Save, so it
 * never saves from an empty baseline. A Save replaces the selection: a change
 * made on that computer after the read is overwritten, as its own picker's
 * last Save wins.
 */
export function PairedChatPluginsPicker({
  target,
  providerType,
  onClose,
  returnFocusRef,
  ownerDocument,
}: {
  target: { projectId: string; worktreeId: string; chatId: string };
  providerType?: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** The composer's document, so a popped-out chat's picker opens there. */
  ownerDocument?: Document;
}): JSX.Element | null {
  const setPairedChatPluginSelections = useChatStore(
    (state) => state.setPairedChatPluginSelections,
  );
  const [read, setRead] = useState<PairedPluginsRead | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reads, setReads] = useState(0);
  const { projectId, worktreeId, chatId } = target;
  // A Save still in flight from the last open is waited for first, so the
  // draft never starts from a selection that Save is about to replace.
  const saveKey = `${projectId}/${worktreeId}/${chatId}`;
  useEffect(() => {
    let current = true;
    setLoading(true);
    selectionSaveSettled(saveKey)
      .then(() =>
        Promise.all([
          readPairedComputerPluginCatalog(projectId),
          readPairedComputerChatPluginSelections({
            projectId,
            worktreeId,
            chatId,
          }),
        ]),
      )
      .then(([catalog, selections]): void => {
        if (!current) return;
        setRead({ catalog, selections });
        setLoadError(false);
      })
      .catch((error: unknown): void => {
        reportClientAppError(error, { source: 'chat_plugins.paired_read' });
        if (!current) return;
        // A failed read never leaves an earlier read to save from.
        setRead(null);
        setLoadError(true);
      })
      .finally((): void => {
        if (current) setLoading(false);
      });
    return (): void => {
      current = false;
    };
  }, [projectId, worktreeId, chatId, saveKey, reads]);
  if (read === null && !loadError) return null;
  return (
    <RemoteControlPluginsPicker
      // A first read that lands after a failure opens afresh on it.
      key={read === null ? 'unread' : 'read'}
      open
      onOpenChange={(open): void => {
        if (!open) onClose();
      }}
      hideTrigger
      {...(returnFocusRef === undefined ? {} : { returnFocusRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
      catalog={read?.catalog ?? null}
      selections={read?.selections ?? NO_SELECTIONS}
      {...(providerType === undefined ? {} : { providerType })}
      loading={loading}
      loadError={loadError}
      onRetryLoad={(): void => setReads((count) => count + 1)}
      // The reads' and the save's failures are recorded where they're caught.
      loadFailureRecorded
      saveFailureRecorded
      brandDisplayName={brandText.appName}
      onChange={(next): Promise<void> => {
        const save = setPairedChatPluginSelections(target, next);
        trackSelectionSave(saveKey, save);
        return save;
      }}
    />
  );
}
