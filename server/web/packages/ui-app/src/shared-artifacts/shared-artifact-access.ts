import {
  SharedArtifactsClientError,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type {
  AnySharedArtifact,
  LiveArtifact,
  SharedArtifact,
  SharedArtifactAudienceInput,
} from '@canopy/protocol/canopy-core';
import type {
  LiveArtifactSource,
  SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import {
  SHARED_ORGANIZATION_FALLBACK_NAME,
  SHARED_TEAM_FALLBACK_NAME,
} from '../sharing/deriveExistingShare';
import {
  NOT_SHARED,
  type ShareAccess,
  type ShareAccessChoice,
} from '../sharing/share-panel/share-access';
import { newSharedArtifactIdempotencyKey } from './shared-artifact-view-model';

export function sharedArtifactAccess(
  artifact: AnySharedArtifact | null,
): ShareAccess {
  if (artifact === null) return NOT_SHARED;
  if (artifact.public.enabled && artifact.publicSharingAllowed)
    return { kind: 'public' };
  const { owner } = artifact;
  if (artifact.shareScope === 'team' && owner.type === 'team')
    return {
      kind: 'team',
      target: {
        id: owner.teamId,
        name: owner.name ?? SHARED_TEAM_FALLBACK_NAME,
        organizationId: owner.organization.id,
        ...(owner.organization.name === null
          ? {}
          : { secondaryLabel: owner.organization.name }),
      },
    };
  if (artifact.shareScope === 'organization' && owner.type === 'organization')
    return {
      kind: 'organization',
      target: {
        id: owner.organizationId,
        name: owner.name ?? SHARED_ORGANIZATION_FALLBACK_NAME,
      },
    };
  if (artifact.kind === 'live' && artifact.shareScope === 'private')
    return { kind: 'private' };
  return NOT_SHARED;
}

type OwnerChoice = Exclude<
  ShareAccessChoice,
  { readonly kind: 'public' } | { readonly kind: 'invited' }
>;

export function sharedArtifactAudienceFor(
  next: OwnerChoice,
): SharedArtifactAudienceInput {
  switch (next.kind) {
    case 'private':
      return { scope: 'private' };
    case 'team':
      return { scope: 'team', teamId: next.target.id };
    case 'organization':
      return { scope: 'organization', organizationId: next.target.id };
  }
}

function ownedBy(artifact: AnySharedArtifact, next: OwnerChoice): boolean {
  const { owner } = artifact;
  if (next.kind === 'private')
    return artifact.shareScope === 'private' && owner.type === 'user';
  if (next.kind === 'team')
    return (
      artifact.shareScope === 'team' &&
      owner.type === 'team' &&
      owner.teamId === next.target.id
    );
  return (
    artifact.shareScope === 'organization' &&
    owner.type === 'organization' &&
    owner.organizationId === next.target.id
  );
}

export class SharedArtifactAccessKeys {
  private readonly keys = new Map<string, string>();

  public keyFor(step: string): string {
    const existing = this.keys.get(step);
    if (existing !== undefined) return existing;
    const key = newSharedArtifactIdempotencyKey();
    this.keys.set(step, key);
    return key;
  }

  public clear(): void {
    this.keys.clear();
  }
}

export interface SharedArtifactAccessDraft {
  readonly source: SharedArtifactSource;
  readonly title: string;
}

export class SharedArtifactAccessPartialError extends Error {
  public readonly artifact: AnySharedArtifact;
  public readonly failure: unknown;

  public constructor(artifact: AnySharedArtifact, failure: unknown) {
    super('Only part of the access change was applied.');
    this.name = 'SharedArtifactAccessPartialError';
    this.artifact = artifact;
    this.failure = failure;
  }
}

interface SharedArtifactAccessCalls<T extends AnySharedArtifact> {
  readonly create?: (input: {
    readonly audience: SharedArtifactAudienceInput;
    readonly public?: boolean;
    readonly idempotencyKey: string;
  }) => Promise<T>;
  readonly setPublic: (input: {
    readonly artifactId: string;
    readonly public: boolean;
    readonly idempotencyKey: string;
  }) => Promise<T>;
  readonly updateAudience: (input: {
    readonly artifactId: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly idempotencyKey: string;
  }) => Promise<T>;
}

export async function applySharedArtifactAccess(input: {
  readonly client: SharedArtifactsClient;
  readonly artifact: SharedArtifact | null;
  readonly draft?: SharedArtifactAccessDraft;
  readonly next: ShareAccessChoice;
  readonly keys: SharedArtifactAccessKeys;
  readonly publicLinkOrganizationId?: string | null;
}): Promise<SharedArtifact> {
  const { client, draft } = input;
  return applyAccessWith<SharedArtifact>(
    {
      ...(draft === undefined || client.create === undefined
        ? {}
        : {
            create: (step) => {
              if (client.create === undefined)
                throw new SharedArtifactsClientError({
                  kind: 'capability_unavailable',
                });
              return client.create({
                source: draft.source,
                title: draft.title,
                ...step,
              });
            },
          }),
      setPublic: (step) => client.setPublic(step),
      updateAudience: (step) => client.updateAudience(step),
    },
    input.artifact,
    draft?.title ?? '',
    input,
  );
}

export interface LiveArtifactAccessDraft {
  readonly source: LiveArtifactSource;
  readonly title: string;
}

function liveOnly(artifact: AnySharedArtifact): LiveArtifact {
  if (artifact.kind !== 'live')
    throw new SharedArtifactsClientError({ kind: 'unavailable' });
  return artifact;
}

export async function applyLiveArtifactAccess(input: {
  readonly client: SharedArtifactsClient;
  readonly artifact: LiveArtifact | null;
  readonly draft?: LiveArtifactAccessDraft;
  readonly next: ShareAccessChoice;
  readonly keys: SharedArtifactAccessKeys;
  readonly publicLinkOrganizationId?: string | null;
}): Promise<LiveArtifact> {
  const live = input.client.live;
  if (live === undefined)
    throw new SharedArtifactsClientError({ kind: 'capability_unavailable' });
  const { draft } = input;
  return applyAccessWith<LiveArtifact>(
    {
      ...(draft === undefined || live.share === undefined
        ? {}
        : {
            create: (step) => {
              if (live.share === undefined)
                throw new SharedArtifactsClientError({
                  kind: 'capability_unavailable',
                });
              return live.share({
                source: draft.source,
                title: draft.title,
                ...step,
              });
            },
          }),
      setPublic: async (step) => liveOnly(await live.setPublic(step)),
      updateAudience: async (step) => liveOnly(await live.updateAudience(step)),
    },
    input.artifact,
    draft?.title ?? '',
    input,
  );
}

async function applyAccessWith<T extends AnySharedArtifact>(
  calls: SharedArtifactAccessCalls<T>,
  artifact: T | null,
  draftTitle: string,
  input: {
    readonly next: ShareAccessChoice;
    readonly keys: SharedArtifactAccessKeys;
    readonly publicLinkOrganizationId?: string | null;
  },
): Promise<T> {
  const { next, keys } = input;
  if (next.kind === 'invited')
    throw new SharedArtifactsClientError({ kind: 'capability_unavailable' });
  const organizationId = input.publicLinkOrganizationId ?? null;
  const choiceKey =
    next.kind === 'public' || next.kind === 'private'
      ? next.kind
      : `${next.kind}:${next.target.id}`;
  if (artifact === null) {
    const { create } = calls;
    if (create === undefined)
      throw new SharedArtifactsClientError({ kind: 'capability_unavailable' });
    if (next.kind !== 'public')
      return create({
        audience: sharedArtifactAudienceFor(next),
        idempotencyKey: keys.keyFor(`create:${choiceKey}:${draftTitle}`),
      });
    if (organizationId !== null)
      return create({
        audience: { scope: 'organization', organizationId },
        public: true,
        idempotencyKey: keys.keyFor(
          `create:public:${organizationId}:${draftTitle}`,
        ),
      });
    const created = await create({
      audience: { scope: 'private' },
      idempotencyKey: keys.keyFor(`create:private:${draftTitle}`),
    });
    try {
      return await calls.setPublic({
        artifactId: created.id,
        public: true,
        idempotencyKey: keys.keyFor(`public:${created.id}:on`),
      });
    } catch (failure) {
      throw new SharedArtifactAccessPartialError(created, failure);
    }
  }
  if (next.kind === 'public')
    return calls.setPublic({
      artifactId: artifact.id,
      public: true,
      idempotencyKey: keys.keyFor(`public:${artifact.id}:on`),
    });
  let current = artifact;
  if (current.public.enabled)
    current = await calls.setPublic({
      artifactId: current.id,
      public: false,
      idempotencyKey: keys.keyFor(`public:${current.id}:off`),
    });
  if (ownedBy(current, next)) return current;
  try {
    return await calls.updateAudience({
      artifactId: current.id,
      audience: sharedArtifactAudienceFor(next),
      idempotencyKey: keys.keyFor(`audience:${current.id}:${choiceKey}`),
    });
  } catch (failure) {
    if (current !== artifact)
      throw new SharedArtifactAccessPartialError(current, failure);
    throw failure;
  }
}
