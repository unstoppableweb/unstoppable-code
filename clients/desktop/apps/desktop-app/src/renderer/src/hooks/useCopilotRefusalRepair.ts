import { useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  useCopilotServiceRepair,
  type CopilotServiceRepairAction,
  type CopilotServiceRepairState,
} from '@canopy/ui-app/harness-setup';
import { brand } from '@/lib/brand';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { raiseActionFailure } from '@/stores/actionFailureStore';
import { useNavigationStore } from '@/stores/navigationStore';
import type {
  CopilotRefusal,
  CopilotServiceRefusalText,
} from './useCopilotRefusal';

export interface CopilotRefusalRepair {
  readonly message: string | undefined;
  readonly action: CopilotServiceRepairAction | undefined;
  readonly dialog: CopilotServiceRepairState['dialog'];
}

export function useCopilotRefusalRepair(
  refusal:
    | (CopilotServiceRefusalText &
        Partial<Pick<CopilotRefusal, 'copilotEnabled'>>)
    | undefined,
  onSettled: () => void,
  options: {
    readonly ownerDocument?: Document;
    readonly onAsk?: () => void;
  } = {},
): CopilotRefusalRepair {
  const copilot = useOptionalCanopyClient()?.harnessSetup?.copilot;
  const { ownerDocument, onAsk } = options;
  const [continuing, setContinuing] = useState(false);
  const resume = async (restarted: boolean): Promise<void> => {
    if (!copilot) return;
    setContinuing(true);
    try {
      const status = restarted
        ? await copilot.status().catch((cause: unknown) => {
            reportClientAppError(cause);
            return undefined;
          })
        : undefined;
      if (restarted && !(status?.enabled && status.installed)) {
        onAsk?.();
        useNavigationStore.getState().openSettings('account', {
          scrollTo: 'copilot-connection',
          connectCopilot: true,
        });
        return;
      }
      emitPreferencesUpdated(await window.api.loadPreferences());
    } catch (cause) {
      reportClientAppError(cause);
    } finally {
      setContinuing(false);
      onSettled();
    }
  };
  const { message, action, dialog } = useCopilotServiceRepair({
    repairs: copilot?.repairs,
    refusal,
    signsIn: refusal?.copilotEnabled === false,
    appName: brand.displayName,
    cliName: brand.cliName,
    reportError: reportClientAppError,
    ...(ownerDocument ? { ownerDocument } : {}),
    ...(onAsk ? { onAsk } : {}),
    outlivesSurface: {
      showFailure: (failure) =>
        raiseActionFailure('page:copilot', {
          source: 'copilot-service-repair',
          message: failure,
        }),
    },
    onRepaired: (done) => {
      void resume(done === 'restart-background-service');
    },
  });
  return {
    message: message ?? refusal?.message,
    action: action && { ...action, busy: action.busy || continuing },
    dialog,
  };
}
