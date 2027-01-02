import { useEffect, useState } from 'react';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import {
  copilotServiceRefusal,
  type CopilotServiceRefusalText,
} from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { toAppError } from '@canopy/protocol/app-errors';
import { extractIpcErrorMessage } from '@/lib/errors';
import { readDisplayPreferences } from '@/lib/mountReads';
import { emitPreferencesUpdated } from '@/lib/preferences-events';

export type { CopilotServiceRefusalText };

export interface CopilotRefusal extends CopilotServiceRefusalText {
  readonly copilotEnabled: boolean;
}

export function copilotRefusalOf(
  error: unknown,
): CopilotServiceRefusalText | undefined {
  return copilotServiceRefusal(
    toAppError(resolveClientAppError(error))?.detail.operationCode,
    extractIpcErrorMessage(error),
  );
}

async function readCopilotRefusal(): Promise<CopilotRefusal | undefined> {
  const api = window.api.copilotConnection;
  if (!api) return undefined;
  let copilotEnabled = false;
  try {
    const preferences = await readDisplayPreferences('refresh');
    if (preferences.copilotVaultSelection === undefined) return undefined;
    copilotEnabled = preferences.copilotEnabled === true;
    const status = await api.status();
    if (!status.enabled) await api.listModels();
    else if (status.supported && status.installed)
      emitPreferencesUpdated(preferences);
    return undefined;
  } catch (error) {
    const refusal = copilotRefusalOf(error);
    if (refusal) return { ...refusal, copilotEnabled };
    reportClientAppError(error);
    return undefined;
  }
}

export function useCopilotRefusal(
  disconnected: boolean,
  open: boolean,
  readRound: number,
): CopilotRefusal | undefined {
  const [read, setRead] = useState<{
    readonly round: number;
    readonly refusal: CopilotRefusal | undefined;
  }>();
  useEffect(() => {
    if (!disconnected) {
      setRead(undefined);
      return;
    }
    if (!open) return;
    let current = true;
    void readCopilotRefusal().then((next) => {
      if (current) setRead({ round: readRound, refusal: next });
    });
    return (): void => {
      current = false;
    };
  }, [disconnected, open, readRound]);
  return disconnected && read?.round === readRound ? read.refusal : undefined;
}
