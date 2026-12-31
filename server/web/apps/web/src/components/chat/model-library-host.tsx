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

export interface PendingModel {
  readonly token: number;
  readonly kind: 'returned' | 'unlocked';
  readonly modelId: string;
  readonly harness?: AgentExecutionHarness;
  readonly chatId: string | undefined;
  readonly application?: 'applying' | 'failed';
}

export interface ModelLibraryHost {
  readonly identityKey?: string;
  readonly billingAccountKey?: string;
  readonly access: ModelLibraryAccess | undefined;
  readonly requestPurchase: (pending: PendingModelUnlock) => void;
  readonly pendingModel: PendingModel | null;
  readonly claimPendingModel: (token: number) => boolean;
  readonly applyPendingModel?: (
    token: number,
    select: () => void | Promise<boolean>,
  ) => void;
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

export function useModelLibraryHost(): ModelLibraryHost | null {
  return useContext(ModelLibraryHostContext);
}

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
  } catch {}
}
