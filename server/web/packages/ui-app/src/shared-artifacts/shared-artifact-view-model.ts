import type {
  SharedArtifactFailure,
  SharedArtifactLoad,
} from '@canopy/app-state/shared-artifacts';
import type {
  AnySharedArtifact,
  SharedArtifact,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  SharedArtifactViewer,
  SharedArtifactsHost,
} from './shared-artifacts-host';

export type SharedArtifactViewerState =
  | { readonly status: 'unavailable' }
  | { readonly status: 'unshared' }
  | { readonly status: 'loading' }
  | { readonly status: 'signIn' }
  | { readonly status: 'noAccess' }
  | { readonly status: 'error'; readonly failure: SharedArtifactFailure }
  | { readonly status: 'takenDown'; readonly artifact: SharedArtifact }
  | { readonly status: 'ready'; readonly artifact: SharedArtifact };

export function deriveSharedArtifactViewerState(input: {
  readonly view: boolean;
  readonly hasClient: boolean;
  readonly load: SharedArtifactLoad;
  readonly signedIn: boolean;
}): SharedArtifactViewerState {
  const { load } = input;
  if (!input.view || !input.hasClient || load.status === 'unavailable')
    return { status: 'unavailable' };
  if (
    load.status === 'failed' &&
    load.failure.kind === 'capability_unavailable'
  )
    return { status: 'unavailable' };
  if (load.status === 'unshared') return { status: 'unshared' };
  if (load.status === 'loading') return { status: 'loading' };
  if (load.status === 'failed') {
    if (load.failure.kind === 'unauthenticated') return { status: 'signIn' };
    if (load.failure.kind === 'not_found')
      return { status: input.signedIn ? 'noAccess' : 'signIn' };
    return { status: 'error', failure: load.failure };
  }
  const { artifact } = load.result;
  if (artifact.takedown !== null) return { status: 'takenDown', artifact };
  return { status: 'ready', artifact };
}

export function isSharedArtifactEffectivelyPublic(
  artifact: Pick<
    SharedArtifact,
    'public' | 'publicSharingAllowed' | 'takedown'
  >,
): boolean {
  return (
    artifact.public.enabled &&
    artifact.publicSharingAllowed &&
    artifact.takedown === null
  );
}

export function isSharedArtifactPublicLinkPaused(
  artifact: Pick<SharedArtifact, 'public' | 'publicSharingAllowed'>,
): boolean {
  return artifact.public.enabled && !artifact.publicSharingAllowed;
}

export function showsSharedArtifactPausedNotice(
  artifact: Pick<
    SharedArtifact,
    'public' | 'publicSharingAllowed' | 'permissions'
  >,
): boolean {
  return (
    isSharedArtifactPublicLinkPaused(artifact) &&
    artifact.permissions.canSetPublic
  );
}

export function isOutsideSharedArtifactAudience(
  owner: SharedArtifact['owner'] | null | undefined,
  viewer: SharedArtifactViewer,
): boolean {
  if (!viewer.signedIn || owner === null || owner === undefined) return true;
  switch (owner.type) {
    case 'user':
      return viewer.userId === undefined || viewer.userId !== owner.userId;
    case 'organization':
      return !viewer.organizationIds.includes(owner.organizationId);
    case 'team':
      return !viewer.organizationIds.includes(owner.organization.id);
    default:
      return true;
  }
}

export function canManageSharedArtifact(
  artifact: Pick<SharedArtifact, 'permissions'>,
): boolean {
  const { permissions } = artifact;
  return (
    permissions.canChangeAudience ||
    permissions.canSetPublic ||
    permissions.canUnshare
  );
}

export function canRenameSharedArtifact(
  host: Pick<SharedArtifactsHost, 'capabilities'>,
  artifact: Pick<AnySharedArtifact, 'permissions' | 'takedown'>,
): boolean {
  return (
    host.capabilities.rename === true &&
    artifact.takedown === null &&
    artifact.permissions.canEdit
  );
}

export function canReportSharedArtifact(
  artifact: Pick<SharedArtifact, 'permissions'>,
): boolean {
  return !artifact.permissions.canEdit;
}

export function newSharedArtifactIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function')
    return cryptoApi.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function formatSharedArtifactTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

export function sharedArtifactWorkOrganizationId(
  work: WorkspaceContext | undefined,
  navigation: WorkspaceContext | undefined,
  personalOrganizationId: string | null,
): string | null {
  const context = work ?? navigation;
  if (context?.kind !== 'organization') return null;
  return context.organizationId.toLowerCase() ===
    personalOrganizationId?.toLowerCase()
    ? null
    : context.organizationId;
}
