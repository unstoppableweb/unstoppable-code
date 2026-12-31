import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { useSharedArtifactsHost } from './shared-artifacts-host';

/**
 * A Share control's state (CAN-8018, docs/shared-artifacts.md "Share
 * control states"), read from the host port's capability and never from the
 * host's identity:
 *
 * - no host port, or `view` false: hidden;
 * - `view` without `create`: disabled, with the reason;
 * - `create`: enabled when the surface also has a share handler, hidden
 *   otherwise (a pop-out surface with no dialog host).
 */
export type SharedArtifactShareControlState =
  | { readonly state: 'hidden' }
  | { readonly state: 'disabled'; readonly reason: string }
  | { readonly state: 'enabled' };

export function sharedArtifactShareControlState(
  capabilities: { readonly create: boolean; readonly view: boolean } | null,
  hasHandler: boolean,
): SharedArtifactShareControlState {
  if (capabilities === null || !capabilities.view) return { state: 'hidden' };
  if (!capabilities.create)
    return { state: 'disabled', reason: SHARED_ARTIFACT_COPY.shareUnavailable };
  return hasHandler ? { state: 'enabled' } : { state: 'hidden' };
}

/**
 * A menu row's share option for a control state (CAN-8219): absent while the
 * control is hidden, listed with the reason while it is disabled.
 */
export function sharedArtifactShareMenuOption(
  control: SharedArtifactShareControlState,
  onSelect: () => void,
):
  | { readonly onSelect: () => void; readonly disabledReason?: string }
  | undefined {
  if (control.state === 'hidden') return undefined;
  return control.state === 'disabled'
    ? { onSelect, disabledReason: control.reason }
    : { onSelect };
}

/** The Share control's state for the mounted host port. */
export function useSharedArtifactShareControl(
  hasHandler: boolean,
): SharedArtifactShareControlState {
  const host = useSharedArtifactsHost();
  return sharedArtifactShareControlState(
    host === null ? null : host.capabilities,
    hasHandler,
  );
}
