import { useCallback, useState } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import type { BrowserProfileSelection } from '@canopy/protocol/browser-profiles';
import {
  inlineFailureWithMainSentence,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { useBrowserStore } from '@/stores/browserStore';

const SWITCH_FAILED = "Couldn't switch profiles.";

type SwitchOutcome =
  | { readonly kind: 'notice'; readonly message: string }
  | { readonly kind: 'failure'; readonly failure: InlineFailure };

interface BrowserProfileSwitch {
  readonly switching: boolean;
  readonly outcome: SwitchOutcome | null;
  readonly dismissOutcome: () => void;
  readonly defaultFailure: InlineFailure | null;
  readonly setDefaultFailure: (failure: InlineFailure | null) => void;
  readonly switchTo: (selection: BrowserProfileSelection) => void;
}

export function useBrowserProfileSwitch(
  snapshot: BrowserSessionSnapshot,
): BrowserProfileSwitch {
  const browserId = snapshot.id;
  const runtimeGeneration = snapshot.profile?.runtimeGeneration;
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [result, setResult] = useState<{
    readonly browserId: string;
    readonly outcome: SwitchOutcome;
  } | null>(null);

  const [lateDefault, setLateDefault] = useState<{
    readonly browserId: string;
    readonly failure: InlineFailure;
  } | null>(null);

  const switchTo = useCallback(
    (selection: BrowserProfileSelection): void => {
      const finish = (outcome: SwitchOutcome): void =>
        setResult({ browserId, outcome });
      if (runtimeGeneration === undefined) {
        finish({
          kind: 'notice',
          message: 'Wait for this tab to finish opening, then switch again.',
        });
        return;
      }
      setResult(null);
      setSwitchingId(browserId);
      window.api.browser
        .switchProfile({
          operationId: crypto.randomUUID(),
          browserId,
          expectedRuntimeGeneration: runtimeGeneration,
          selection,
          mode: 'replace',
        })
        .then((switched) => {
          useBrowserStore.getState().applySnapshot(switched.browser);
          if (switched.message)
            finish({ kind: 'notice', message: switched.message });
          else if (switched.status === 'cancelled')
            finish({
              kind: 'notice',
              message: 'Profile not switched. This page is still open.',
            });
        })
        .catch((cause: unknown) => {
          const appError = toAppError(resolveClientAppError(cause));
          finish({
            kind: 'failure',
            failure: appError
              ? inlineFailureWithMainSentence(appError, SWITCH_FAILED)
              : { error: SWITCH_FAILED },
          });
        })
        .finally(() =>
          setSwitchingId((current) => (current === browserId ? null : current)),
        );
    },
    [browserId, runtimeGeneration],
  );

  return {
    switching: switchingId === browserId,
    outcome: result?.browserId === browserId ? result.outcome : null,
    dismissOutcome: useCallback((): void => setResult(null), []),
    defaultFailure:
      lateDefault?.browserId === browserId ? lateDefault.failure : null,
    setDefaultFailure: useCallback(
      (failure: InlineFailure | null): void =>
        setLateDefault(failure && { browserId, failure }),
      [browserId],
    ),
    switchTo,
  };
}
