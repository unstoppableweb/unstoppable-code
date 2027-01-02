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
      loadFailureRecorded
      saveFailureRecorded
      brandDisplayName={brandText.appName}
      onChange={(next): Promise<void> => {
        const save = setPairedChatPluginSelections(
          target,
          next,
          read?.selections ?? NO_SELECTIONS,
        );
        trackSelectionSave(saveKey, save);
        return save;
      }}
    />
  );
}
