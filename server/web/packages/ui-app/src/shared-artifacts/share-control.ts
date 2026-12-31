import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';
import { useSharedArtifactsHost } from './shared-artifacts-host';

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

export function useSharedArtifactShareControl(
  hasHandler: boolean,
): SharedArtifactShareControlState {
  const host = useSharedArtifactsHost();
  return sharedArtifactShareControlState(
    host === null ? null : host.capabilities,
    hasHandler,
  );
}
