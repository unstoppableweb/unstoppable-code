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
  /** The catalog the composer's props carry. */
  readonly catalog: ModelCatalog | undefined;
  /**
   * Access a host hands the composer directly: the pre-session composer's,
   * which has no chat surface around it. Otherwise it is read from the
   * surface, for cloud destinations only.
   */
  readonly access: ModelLibraryAccess | undefined;
  /** The composer targets a cloud project. */
  readonly cloudScope: boolean;
  /** The cloud project is the viewer's Personal workspace. */
  readonly cloudPersonal?: boolean;
  readonly chatId: string | undefined;
  readonly currentModel: string | undefined;
  readonly onSelectModel:
    | ((
        modelId: string,
        harness?: AgentExecutionHarness,
      ) => void | Promise<boolean>)
    | undefined;
  /** The composer's contents, stashed across a guest's sign-in. */
  readonly draftSnapshot: () => GuestDraftSnapshot;
}

export interface ComposerModelLibrary {
  readonly loading: boolean;
  readonly failure: { message: string; reported: boolean } | undefined;
  /** Hides the failure; the next failed change shows it again. */
  readonly dismissFailure: () => void;
  readonly dialog: JSX.Element | null;
  /**
   * The rows to offer for a catalog, with the eligibility the picker locks
   * rows by. A function because the composer renders more than one source of
   * the same catalog (its props, and a first screen's reads).
   */
  readonly rowsOf: (
    catalog: ModelCatalog | undefined,
  ) => ModelCatalog | undefined;
  /** For `RemoteControlModelPicker`; absent when nothing is locked or recoverable. */
  readonly modelLibrary: RemoteControlModelPickerProps['modelLibrary'];
  /** The select handler to give the picker in place of the host's. */
  readonly onSelectModel: RemoteControlModelPickerProps['onSelect'] | undefined;
  /**
   * The resolved access forwarded to the picker, present only when this
   * composer's work is known to be Personal. It no longer changes the balance
   * label, which always reads `AI Credits` (CAN-4769).
   */
  readonly labelAccess: ModelLibraryAccess | undefined;
}

/**
 * Model-library access for one composer: which rows are locked, what a locked
 * row does, and the model waiting to be applied here once it is unlocked.
 *
 * A locked row never selects. A guest signs in (and is told when a purchase
 * follows); a signed-in account opens checkout in place. Where neither is
 * possible from this composer the rows are left as they were, and the server's
 * refusal on selection opens the recovery instead.
 */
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
        // CAN-4703 — name the gated model when this composer lists it.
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
            // A pick the visitor makes themselves outranks one still waiting
            // on a sign-in or a purchase.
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
    // Waits for the row: its presence is what says this owner's catalog, and
    // so its access, has landed in this composer.
    if (
      pendingModel === null ||
      pendingModel.application !== undefined ||
      pendingRow === undefined ||
      claimPendingModel === undefined ||
      applicationSelect === undefined ||
      // Still a guest: sign-in was not completed, so there is nothing to do.
      isGuest
    ) {
      return;
    }
    if (pendingRow.libraryEligibility === 'locked') {
      if (!claimPendingModel(pendingModel.token)) return;
      // Signed in and still locked: checkout is what remains. A model that a
      // purchase was meant to unlock is never sent back to checkout.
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
    // The host's own setter: the same path a pick from the menu takes.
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
