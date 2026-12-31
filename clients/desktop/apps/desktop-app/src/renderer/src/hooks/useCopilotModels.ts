import { useEffect, useState } from 'react';
import type { CopilotModelEntry } from '@canopy/desktop-shared/types';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { extractIpcErrorMessage, extractIpcErrorName } from '@/lib/errors';
import {
  copilotRefusalOf,
  type CopilotServiceRefusalText,
} from './useCopilotRefusal';

const EMPTY: CopilotModelEntry[] = [];

type CopilotModelsNote =
  | CopilotServiceRefusalText
  | { readonly message: string; readonly repair?: undefined };

const NAMED_FAILURES = new Set([
  'CopilotPolicyError',
  'CopilotSignInExpiredError',
]);

async function describeCopilotModelsFailure(
  error: unknown,
): Promise<CopilotModelsNote> {
  const name = extractIpcErrorName(error);
  if (name && NAMED_FAILURES.has(name))
    return { message: extractIpcErrorMessage(error) };
  const refusal =
    copilotRefusalOf(error) ??
    (await window.api.copilotConnection
      ?.status()
      .then(() => undefined, copilotRefusalOf));
  return (
    refusal ?? {
      message: "Couldn't load Copilot models. Reopen this menu to retry.",
    }
  );
}

export function useCopilotModels(
  available: boolean,
  open: boolean,
  readRound: number,
): {
  models: CopilotModelEntry[];
  message?: string;
  refusal?: CopilotServiceRefusalText;
} {
  const entries = useModelCatalogStore(
    (state) => state.snapshot?.copilot ?? EMPTY,
  );
  const [note, setNote] = useState<CopilotModelsNote>();
  useEffect(() => {
    if (!available || !open) return;
    let current = true;
    setNote({ message: 'Loading Copilot models…' });
    void window.api.copilotConnection?.listModels().then(
      (models) => {
        if (current)
          setNote(
            models.length
              ? undefined
              : {
                  message: 'No Copilot models are available for this account.',
                },
          );
      },
      (error: unknown) => {
        void describeCopilotModelsFailure(error).then((failure) => {
          if (current) setNote(failure);
        });
      },
    );
    return (): void => {
      current = false;
    };
  }, [available, open, readRound]);
  return {
    models: available ? entries : EMPTY,
    message: available ? note?.message : undefined,
    ...(available && note?.repair ? { refusal: note } : {}),
  };
}
