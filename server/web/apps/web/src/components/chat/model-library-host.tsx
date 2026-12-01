'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { browserTelemetry } from '@/lib/browser-telemetry';
import {
  isModelLibraryAccess,
  type ModelLibraryAccess,
  type AgentExecutionHarness,
} from '@canopy/protocol/models';
import {
  isBillingIntentIdentifier,
  isModelLibraryUnlockSource,
  type ModelLibraryUnlockSource,
} from '@canopy/protocol/billing';
import type { PendingModelUnlock } from '@/lib/cloud/model-unlock-intent';

/**
 * A model waiting to be applied by the composer it was picked in.
 *
 * - `returned`: the visitor came back from sign-in. The composer reads its
 *   owner's access and either applies the model or opens checkout.
 * - `unlocked`: a purchase unlocked the library. The composer applies it and
 *   never opens checkout for it again.
 */
export interface PendingModel {
  readonly token: number;
  readonly kind: 'returned' | 'unlocked';
  readonly modelId: string;
  readonly harness?: AgentExecutionHarness;
  /** The chat it was picked in; `undefined` is the New Task composer. */
  readonly chatId: string | undefined;
  readonly application?: 'applying' | 'failed';
}

/**
 * What the chat surface offers its composers for model-library recovery.
 *
 * `access` is the WORK OWNER's, for the catalog the composers are showing. It
 * is not the signed-in account's personal access: a chat in an organization's
 * project is unlocked by that organization, not by its member's own purchase.
 */
export interface ModelLibraryHost {
  /** Authentication generation and stable payer, shared with host adapters. */
  readonly identityKey?: string;
  readonly billingAccountKey?: string;
  readonly access: ModelLibraryAccess | undefined;
  /** Open checkout in place for the owner `access` describes. */
  readonly requestPurchase: (pending: PendingModelUnlock) => void;
  readonly pendingModel: PendingModel | null;
  /** Take the pending model. True for exactly one caller, once. */
  readonly claimPendingModel: (token: number) => boolean;
  /** Keep a paid intent until its normal model mutation acknowledges success. */
  readonly applyPendingModel?: (
    token: number,
    select: () => void | Promise<boolean>,
  ) => void;
  /**
   * The visitor picked a model themselves in this composer, which outranks
   * anything still pending for it.
   */
  readonly noteSelection: (chatId: string | undefined) => void;
}

const ModelLibraryHostContext = createContext<ModelLibraryHost | null>(null);

export function ModelLibraryHostProvider({
  host,
  children,
}: {
  readonly host: ModelLibraryHost;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ModelLibraryHostContext.Provider value={host}>
      {children}
    </ModelLibraryHostContext.Provider>
  );
}

/**
 * Soft read: `null` outside a provider, which is every composer that is not
 * on the chat surface. Those render the picker as they always have.
 */
export function useModelLibraryHost(): ModelLibraryHost | null {
  return useContext(ModelLibraryHostContext);
}

/** Web's existing RUM transport observes recovery; it never authorizes it. */
export function recordModelLibraryEvent(
  event: 'billing:model_recovery_view' | 'billing:model_access_update',
  access: ModelLibraryAccess | undefined,
  source: ModelLibraryUnlockSource,
  modelId?: string,
): void {
  if (!isModelLibraryAccess(access) || !isModelLibraryUnlockSource(source))
    return;
  try {
    browserTelemetry.addProductAction(event, {
      recovery_source: source,
      library_access: access,
      ...(isBillingIntentIdentifier(modelId) ? { model_id: modelId } : {}),
    });
  } catch {
    // Collector availability must never affect checkout or model application.
  }
}
