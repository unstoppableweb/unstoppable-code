import { useCallback, useEffect, useState, type JSX } from 'react';
import type { AiGatewayConnectionKeyProps } from '@canopy/ui-app/settings/host';
import {
  AiGatewayConnectionSlot,
  type AiGatewayKeyState,
} from '@canopy/ui-app/settings/ai-gateway/AiGatewayConnectionSlot';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { notifyModelGatewayCredentialChanged } from '@/lib/integrationConnectionEvents';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/** Shared credential presentation; the host alone loads and writes the secret. */
export function DesktopAiGatewayConnectionKey({
  organizationId,
  baseUrl,
  gatewayKind,
  gatewayId,
  revision,
  label,
  onReadinessChange,
}: AiGatewayConnectionKeyProps): JSX.Element {
  const [state, setState] = useState<AiGatewayKeyState>({ kind: 'loading' });
  const [changes, setChanges] = useState(0);
  useEffect(
    () =>
      window.api.onModelGatewayCredentialChanged?.(
        (changed, changedGateway) => {
          // Another gateway's key changing leaves this one's as it was.
          if (
            changed === organizationId &&
            // Without an id this reads the default, whichever
            // id a change names, so any change re-reads it.
            (gatewayId === undefined ||
              changedGateway === undefined ||
              changedGateway === gatewayId)
          )
            setChanges((count) => count + 1);
        },
      ),
    [organizationId, gatewayId],
  );
  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'loading' });
    void window.api
      .loadModelGatewayCredential(organizationId, baseUrl, gatewayId)
      .then(
        (stored) => {
          if (cancelled) return;
          if (stored.secureStorageFailure || !stored.storageAvailable) {
            setState({ kind: 'unavailable' });
            onReadinessChange?.(false);
            return;
          }
          const matches =
            normalizeModelGatewayBaseUrl(stored.baseUrlAtSave) ===
            normalizeModelGatewayBaseUrl(baseUrl);
          const ready = Boolean(stored.apiKey && matches && !stored.lastError);
          onReadinessChange?.(ready);
          const prefix = /^[a-z]{2,4}-/i.exec(stored.apiKey)?.[0] ?? '';
          setState(
            stored.apiKey && matches
              ? {
                  kind: 'stored',
                  suffix: `${prefix}…${stored.apiKey.slice(-4)}`,
                  failed: Boolean(stored.lastError),
                }
              : { kind: 'missing' },
          );
        },
        () => {
          if (!cancelled) {
            setState({ kind: 'unavailable' });
            onReadinessChange?.(false);
          }
        },
      );
    return (): void => {
      cancelled = true;
    };
  }, [
    organizationId,
    baseUrl,
    gatewayId,
    revision,
    changes,
    onReadinessChange,
  ]);
  const save = useCallback(
    async (apiKey: string): Promise<string | null> => {
      try {
        // This existing repair operation remains available to members and when setup is off.
        const result = await window.api.saveModelGatewayCredential({
          organizationId,
          baseUrl,
          apiKey,
          ...(gatewayKind ? { kind: gatewayKind } : {}),
          // The key goes to this gateway's slot, never another gateway's
          // at the same URL.
          ...(gatewayId ? { gatewayId } : {}),
        });
        if (result.secureStorageFailure)
          return "Couldn't save your key. Unlock secure storage and try again.";
        if (!result.valid)
          return "Couldn't validate your API key. Check the key and try again.";
        notifyModelGatewayCredentialChanged();
        setChanges((count) => count + 1);
        return null;
      } catch (cause) {
        // Preserve IPC linkage with the caught value. appErrorException emits only
        // catalog summary/code and permitted native frames, never transport messages or secrets.
        reportClientAppError(cause, {
          surface: 'inline',
        });
        return "Couldn't save your API key. Try again.";
      }
    },
    [organizationId, baseUrl, gatewayKind, gatewayId],
  );
  return (
    <AiGatewayConnectionSlot
      key={`${organizationId}/${gatewayId ?? ''}/${baseUrl}`}
      state={state}
      label={label}
      save={save}
      replayBlock={REPLAY_BLOCK_CLASS}
    />
  );
}
