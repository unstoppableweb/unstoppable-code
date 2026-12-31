import {
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { useStore } from 'zustand';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  CatalogDefaultsChangedError,
  CoreCoworkOutcomeUnknownError,
  type CloudChatCatalog,
} from '@canopy/app-state/core-cowork';
import {
  PluginsPickerDefaultsChangedError,
  RemoteControlPluginsPicker,
} from '@canopy/ui-app';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { brandText } from '@/lib/brand';
import type { CloudChatThreadTarget } from '@canopy/app-state/core-cowork';
import {
  selectionSaveSettled,
  trackSelectionSave,
} from '@/stores/chat/web-core/selection-saves';
import { taskCreationSettled } from '@/stores/chat/web-core/task-creations';
import { webCoreScopeId } from '@/lib/chat-authority';
import { useCloudChatCatalog } from './cloud-chat-catalog';
import { useCanopyCloudAccountState } from '../hooks/useCanopyCloudAccountState';
import { CloudCopyConsentHost } from './CloudCopyConsentHost';
import {
  localPickerItem,
  localUploadRows,
  readLocalCatalog,
  selectionForCloudEntry,
  type LocalCatalog,
} from './cloud-picker-local-items';
import type { CloudCapabilityUploadRow } from '@canopy/app-state/core-cowork';
import type { RemoteControlPluginsLocalItemsSeam } from '@canopy/ui-app';

type AddedSelection = Awaited<
  ReturnType<RemoteControlPluginsLocalItemsSeam['onAdd']>
>;

export function CloudChatPluginsPicker({
  target,
  onClose,
  returnFocusRef,
  ownerDocument,
}: {
  target: CloudChatThreadTarget;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  ownerDocument?: Document;
}): JSX.Element | null {
  const catalog = useCloudChatCatalog(target);
  if (catalog === null) return null;
  return (
    <CatalogPicker
      catalog={catalog}
      chatId={target.key}
      projectId={webCoreScopeId(target.workspaceId)}
      worktreeId={webCoreScopeId(target.worktreeId)}
      onClose={onClose}
      {...(returnFocusRef === undefined ? {} : { returnFocusRef })}
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
    />
  );
}

function CatalogPicker({
  catalog,
  chatId,
  projectId,
  worktreeId,
  onClose,
  returnFocusRef,
  ownerDocument,
}: {
  catalog: CloudChatCatalog;
  chatId: string;
  projectId: string;
  worktreeId: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  ownerDocument?: Document;
}): JSX.Element {
  const [read, setRead] = useState(false);
  const closeUncreated = useEffectEvent((): void => onClose());
  useEffect(() => {
    let current = true;
    void taskCreationSettled({ projectId, worktreeId }).then(
      () =>
        selectionSaveSettled(chatId)
          .then(() => catalog.refresh())
          .then((): void => {
            if (current) setRead(true);
          })
          .catch((error: unknown): void => {
            reportClientAppError(error);
          }),
      (): void => {
        if (current) closeUncreated();
      },
    );
    return (): void => {
      current = false;
    };
  }, [catalog, chatId, projectId, worktreeId]);
  const state = useStore(catalog.store);
  const accountId = useCanopyCloudAccountState().account?.account?.id ?? null;
  const [local, setLocal] = useState<LocalCatalog | null>(null);
  const [consent, setConsent] = useState<{
    readonly row: CloudCapabilityUploadRow;
    readonly resolve: (added: AddedSelection) => void;
  } | null>(null);
  const [localReads, setLocalReads] = useState(0);
  useEffect(() => {
    if (!read) return;
    let current = true;
    void readLocalCatalog().then(
      (next): void => {
        if (current) setLocal(next);
      },
      (error: unknown): void => {
        reportClientAppError(error);
      },
    );
    return (): void => {
      current = false;
    };
  }, [read, localReads]);
  const installedSkills = useFeatureFlagsStore((flags) =>
    flags.isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopCloudCopyInstalledSkills.key,
    ),
  );
  const harness = state.models.find(
    (model) => model.id === state.currentModel,
  )?.harness;
  const rows = useMemo(
    () =>
      local === null
        ? []
        : localUploadRows(
            local,
            state.entries,
            harness,
            state.thisDesktopUploads,
            installedSkills,
          ),
    [local, state.entries, harness, state.thisDesktopUploads, installedSkills],
  );
  const localItems: RemoteControlPluginsLocalItemsSeam | undefined =
    accountId === null || rows.length === 0
      ? undefined
      : {
          items: rows.map(localPickerItem),
          onAdd: (key) =>
            new Promise<AddedSelection>((resolve) => {
              const row = rows.find((item) => item.localEntry.entryId === key);
              if (row === undefined) {
                resolve(null);
                return;
              }
              setConsent({ row, resolve });
            }),
        };
  const [retrying, setRetrying] = useState(false);
  const retryRead = (): void => {
    setRetrying(true);
    void catalog
      .refresh()
      .then((): void => setRead(true), reportClientAppError)
      .finally((): void => setRetrying(false));
  };
  return (
    <>
      <RemoteControlPluginsPicker
        key={state.plugins === null ? 'unread' : 'read'}
        open={(read && state.status === 'ready') || state.status === 'error'}
        onOpenChange={(open): void => {
          if (!open) onClose();
        }}
        hideTrigger
        {...(returnFocusRef === undefined ? {} : { returnFocusRef })}
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
        catalog={state.plugins}
        loadError={state.status === 'error'}
        loading={retrying}
        onRetryLoad={retryRead}
        loadFailureRecorded
        selections={state.selections}
        {...(state.selectionDefaultsRevision === null
          ? {}
          : { defaultsRevision: state.selectionDefaultsRevision })}
        brandDisplayName={brandText.appName}
        {...(localItems === undefined ? {} : { localItems })}
        saveFailureRecorded
        onChange={(next, base): Promise<void> => {
          const save = catalog.setSelections(next, base.defaultsRevision);
          trackSelectionSave(chatId, save);
          return save.catch((error: unknown) => {
            if (error instanceof CoreCoworkOutcomeUnknownError) return;
            if (error instanceof CatalogDefaultsChangedError)
              throw new PluginsPickerDefaultsChangedError();
            reportClientAppError(error);
            throw error;
          });
        }}
      />
      {consent !== null && accountId !== null && (
        <CloudCopyConsentHost
          row={consent.row}
          accountId={accountId}
          {...(ownerDocument === undefined ? {} : { ownerDocument })}
          onDone={(cloudEntryId): void => {
            const { resolve } = consent;
            setConsent(null);
            void catalog
              .refresh()
              .then(() => {
                setLocalReads((count) => count + 1);
                resolve(
                  selectionForCloudEntry(
                    catalog.store.getState().entries,
                    cloudEntryId,
                  ),
                );
              })
              .catch((error: unknown): void => {
                reportClientAppError(error);
                resolve(null);
              });
          }}
          onCancel={(): void => {
            consent.resolve(null);
            setConsent(null);
          }}
        />
      )}
    </>
  );
}
