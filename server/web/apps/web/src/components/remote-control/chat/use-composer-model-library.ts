'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { presentModelSelectionFailure } from '@/lib/remote-control/model-selection-failure';
import {
  resolveModelSelectionMetadata,
  type AgentExecutionHarness,
  type ModelCatalog,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { RemoteControlModelPickerProps } from '@canopy/ui-app';
import {
  recordModelLibraryEvent,
  useModelLibraryHost,
} from '@/components/chat/model-library-host';
import {
  modelUnlockSignInPrompt,
  useGuestGate,
  type GuestDraftSnapshot,
} from '@/components/guest-gate';
import { useBrandOptional } from '@/components/brand-provider';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { resolveComposerModelLibrary } from '@/lib/cloud/model-catalog-projection';
import {
  buildModelUnlockReturnPath,
  modelLibraryRecoveryAction,
} from '@/lib/cloud/model-unlock-intent';

export interface ComposerModelLibraryInput {
  readonly catalog: ModelCatalog | undefined;
  readonly access: ModelLibraryAccess | undefined;
  readonly cloudScope: boolean;
  readonly cloudPersonal?: boolean;
  readonly chatId: string | undefined;
  readonly currentModel: string | undefined;
  readonly onSelectModel:
    | ((
        modelId: string,
        harness?: AgentExecutionHarness,
      ) => void | Promise<boolean>)
    | undefined;
  readonly draftSnapshot: () => GuestDraftSnapshot;
}

export interface ComposerModelLibrary {
  readonly loading: boolean;
  readonly failure: { message: string; reported: boolean } | undefined;
  readonly dismissFailure: () => void;
  readonly dialog: JSX.Element | null;
  readonly rowsOf: (
    catalog: ModelCatalog | undefined,
  ) => ModelCatalog | undefined;
  readonly modelLibrary: RemoteControlModelPickerProps['modelLibrary'];
  readonly onSelectModel: RemoteControlModelPickerProps['onSelect'] | undefined;
  readonly labelAccess: ModelLibraryAccess | undefined;
}

export function useComposerModelLibrary({
  catalog: suppliedCatalog,
  access: accessOverride,
  cloudScope,
  cloudPersonal = false,
  chatId,
  currentModel,
  onSelectModel,
  draftSnapshot,
}: ComposerModelLibraryInput): ComposerModelLibrary {
  const selectionScope = JSON.stringify([chatId, cloudScope]);
  const liveSelection = useRef({ scope: selectionScope, token: Symbol() });
  useLayoutEffect(() => {
    liveSelection.current = { scope: selectionScope, token: Symbol() };
    return (): void => {
      liveSelection.current = { scope: '', token: Symbol() };
    };
  }, [selectionScope]);
  const [failure, setFailure] = useState<{
    scope: string;
    message: string;
    reported: boolean;
  } | null>(null);
  const commitSelection = useCallback(
    async (
      modelId: string,
      harness?: AgentExecutionHarness,
    ): Promise<boolean> => {
      const token = Symbol();
      liveSelection.current = { scope: selectionScope, token };
      setFailure(null);
      try {
        const applied = await onSelectModel?.(modelId, harness);
        if (applied === false)
          throw new Error('Could not confirm the model change. Try again.');
        return true;
      } catch (cause) {
        if (
          liveSelection.current.scope === selectionScope &&
          liveSelection.current.token === token
        )
          setFailure({
            scope: selectionScope,
            ...presentModelSelectionFailure(cause),
          });
        return false;
      }
    },
    [onSelectModel, selectionScope],
  );
  const guestGate = useGuestGate();
  const appName = useBrandOptional()?.displayName;
  const host = useModelLibraryHost();
  const catalog = suppliedCatalog;
  const applicationSelect = commitSelection;
  const { isGuest } = guestGate;
  const hostAccess = cloudScope || isGuest ? host?.access : undefined;
  const resolved = useMemo(
    () =>
      resolveComposerModelLibrary({
        isGuest,
        access: accessOverride ?? hostAccess,
        catalog,
      }),
    [accessOverride, catalog, hostAccess, isGuest],
  );
  const { access } = resolved;
  const rawAccess = accessOverride ?? hostAccess;
  const rowsOf = useCallback(
    (source: ModelCatalog | undefined): ModelCatalog | undefined => {
      if (source === suppliedCatalog || source === catalog)
        return resolved.catalog;
      return resolveComposerModelLibrary({
        isGuest,
        access: rawAccess,
        catalog: source,
      }).catalog;
    },
    [catalog, isGuest, rawAccess, resolved.catalog, suppliedCatalog],
  );
  const action = modelLibraryRecoveryAction(access);
  const requestPurchase = host?.requestPurchase;

  const onUnlock = useCallback(
    (modelId?: string, harness?: AgentExecutionHarness): void => {
      const pending = {
        ...(modelId === undefined ? {} : { modelId }),
        ...(harness === undefined ? {} : { harness }),
        ...(chatId === undefined ? {} : { chatId }),
      };
      if (
        access === 'needs_sign_in' ||
        access === 'needs_sign_in_then_purchase'
      ) {
        recordModelLibraryEvent(
          'billing:model_recovery_view',
          access,
          'picker',
          modelId,
        );
        const modelLabel =
          modelId === undefined
            ? undefined
            : resolveModelSelectionMetadata({ catalog, selection: modelId })
                .metadataRow?.label;
        guestGate.interceptSignIn(
          modelUnlockSignInPrompt(
            access,
            buildModelUnlockReturnPath(
              pending,
              chatId !== undefined && isCloudLocalId(chatId)
                ? cloudExternalIdOf(chatId)
                : undefined,
            ),
            modelLabel === undefined || appName === undefined
              ? undefined
              : { modelLabel, appName },
          ),
          draftSnapshot(),
        );
        return;
      }
      if (access === 'needs_purchase') requestPurchase?.(pending);
    },
    [
      access,
      appName,
      catalog,
      chatId,
      draftSnapshot,
      guestGate,
      requestPurchase,
    ],
  );

  const recoverable =
    action === 'purchase'
      ? requestPurchase !== undefined
      : action !== null && isGuest;
  const modelLibrary = useMemo<RemoteControlModelPickerProps['modelLibrary']>(
    () =>
      access !== undefined && recoverable ? { access, onUnlock } : undefined,
    [access, onUnlock, recoverable],
  );

  const noteSelection = host?.noteSelection;
  const select = useMemo(
    () =>
      onSelectModel === undefined
        ? undefined
        : (modelId: string, harness?: AgentExecutionHarness): void => {
            noteSelection?.(chatId);
            void Promise.resolve(
              harness === undefined
                ? commitSelection(modelId)
                : commitSelection(modelId, harness),
            ).catch(() => undefined);
          },
    [chatId, noteSelection, onSelectModel, commitSelection],
  );

  const pendingModel = host?.pendingModel ?? null;
  const claimPendingModel = host?.claimPendingModel;
  const applyPendingModel = host?.applyPendingModel;
  const pendingRow =
    pendingModel !== null && pendingModel.chatId === chatId
      ? resolveModelSelectionMetadata({
          catalog: resolved.catalog,
          selection: pendingModel.modelId,
        }).metadataRow
      : undefined;
  useEffect(() => {
    if (
      pendingModel === null ||
      pendingModel.application !== undefined ||
      pendingRow === undefined ||
      claimPendingModel === undefined ||
      applicationSelect === undefined ||
      isGuest
    ) {
      return;
    }
    if (pendingRow.libraryEligibility === 'locked') {
      if (!claimPendingModel(pendingModel.token)) return;
      if (pendingModel.kind === 'returned' && action === 'purchase') {
        requestPurchase?.({
          modelId: pendingModel.modelId,
          ...(pendingModel.harness === undefined
            ? {}
            : { harness: pendingModel.harness }),
          ...(chatId === undefined ? {} : { chatId }),
        });
      }
      return;
    }
    if (
      !pendingRow.available ||
      (pendingModel.modelId === currentModel &&
        pendingModel.harness === undefined)
    ) {
      claimPendingModel(pendingModel.token);
      return;
    }
    const applySelection = (): void | Promise<boolean> =>
      applicationSelect(pendingModel.modelId, pendingModel.harness);
    if (applyPendingModel !== undefined) {
      applyPendingModel(pendingModel.token, applySelection);
    } else if (claimPendingModel(pendingModel.token)) {
      void Promise.resolve(applySelection()).catch(() => undefined);
    }
  }, [
    action,
    applicationSelect,
    applyPendingModel,
    chatId,
    claimPendingModel,
    currentModel,
    isGuest,
    onSelectModel,
    pendingModel,
    pendingRow,
    requestPurchase,
  ]);

  const labelPersonal = cloudScope && cloudPersonal;

  return {
    loading: false,
    dialog: null,
    failure: failure?.scope === selectionScope ? failure : undefined,
    dismissFailure: (): void => setFailure(null),
    rowsOf,
    modelLibrary,
    onSelectModel: select,
    labelAccess: labelPersonal ? access : undefined,
  };
}
