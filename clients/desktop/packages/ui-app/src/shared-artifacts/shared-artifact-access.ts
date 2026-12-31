import {
  SharedArtifactsClientError,
  type SharedArtifactsClient,
} from '@canopy/app-core';
import type {
  SharedArtifact,
  SharedArtifactAudienceInput,
} from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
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

/**
 * Share panel v2 for artifacts (CAN-8226): an artifact's access as one
 * General access state, and the client calls that move it. The server
 * computes permissions and enforces every guardrail (D22, P12, P14); this
 * only picks the calls.
 */

/**
 * The artifact's General access: anyone with the link while its public link
 * is on and allowed, else its team or organization owner, else not shared.
 * A link the organization's setting pauses reads as its owner's audience,
 * because only that audience can open it.
 */
export function sharedArtifactAccess(
  artifact: SharedArtifact | null,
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
  return NOT_SHARED;
}

/** The server audience for a team or organization choice. */
export function sharedArtifactAudienceFor(
  next: Exclude<ShareAccessChoice, { readonly kind: 'public' }>,
): SharedArtifactAudienceInput {
  return next.kind === 'team'
    ? { scope: 'team', teamId: next.target.id }
    : { scope: 'organization', organizationId: next.target.id };
}

function ownedBy(
  artifact: SharedArtifact,
  next: Exclude<ShareAccessChoice, { readonly kind: 'public' }>,
): boolean {
  const { owner } = artifact;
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

/**
 * Idempotency keys held across retries of one committed choice: a retry of
 * the same step reuses its key, a different step or input mints a new one.
 * The caller clears them after every successful choice, so a later choice
 * that repeats a step (turning the link off again after turning it back
 * on) gets a new key rather than replaying the earlier answer.
 */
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

/** A draft the panel creates the artifact from on its first audience. */
export interface SharedArtifactAccessDraft {
  readonly source: SharedArtifactSource;
  readonly title: string;
}

/**
 * Raised when a choice's first step landed and a later one failed: a draft
 * created without its public link, or a public link turned off before the
 * owner could move. The artifact changed, so the caller moves to it (a
 * retry then picks up from there and never creates another), and shows
 * `failure`.
 */
export class SharedArtifactAccessPartialError extends Error {
  public readonly artifact: SharedArtifact;
  public readonly failure: unknown;

  public constructor(artifact: SharedArtifact, failure: unknown) {
    super('Only part of the access change was applied.');
    this.name = 'SharedArtifactAccessPartialError';
    this.artifact = artifact;
    this.failure = failure;
  }
}

/**
 * Applies a General access choice and resolves the artifact as it now is.
 *
 * - A draft is created with the chosen team or organization. For anyone
 *   with the link, in org work (`publicLinkOrganizationId`, CAN-8225) it is
 *   created owned by that organization with its link on in one step, so a
 *   refusal creates nothing; in Personal work it is created private and then
 *   its link turned on. Nothing is published before a choice.
 * - Narrowing from public turns the link off first, so a failure that
 *   follows leaves less access, never more; then the owner moves if it
 *   changes.
 * - Widening to public turns the link on and keeps the owner.
 */
export async function applySharedArtifactAccess(input: {
  readonly client: SharedArtifactsClient;
  readonly artifact: SharedArtifact | null;
  readonly draft?: SharedArtifactAccessDraft;
  readonly next: ShareAccessChoice;
  readonly keys: SharedArtifactAccessKeys;
  /** The org work's organization, or null for Personal work (CAN-8225). */
  readonly publicLinkOrganizationId?: string | null;
}): Promise<SharedArtifact> {
  const { client, artifact, draft, next, keys } = input;
  const organizationId = input.publicLinkOrganizationId ?? null;
  const choiceKey =
    next.kind === 'public' ? 'public' : `${next.kind}:${next.target.id}`;
  if (artifact === null) {
    if (draft === undefined || client.create === undefined)
      throw new SharedArtifactsClientError({ kind: 'capability_unavailable' });
    if (next.kind !== 'public')
      return client.create({
        source: draft.source,
        title: draft.title,
        audience: sharedArtifactAudienceFor(next),
        idempotencyKey: keys.keyFor(`create:${choiceKey}:${draft.title}`),
      });
    if (organizationId !== null)
      return client.create({
        source: draft.source,
        title: draft.title,
        audience: { scope: 'organization', organizationId },
        public: true,
        idempotencyKey: keys.keyFor(
          `create:public:${organizationId}:${draft.title}`,
        ),
      });
    const created = await client.create({
      source: draft.source,
      title: draft.title,
      audience: { scope: 'private' },
      idempotencyKey: keys.keyFor(`create:private:${draft.title}`),
    });
    try {
      return await client.setPublic({
        artifactId: created.id,
        public: true,
        idempotencyKey: keys.keyFor(`public:${created.id}:on`),
      });
    } catch (failure) {
      throw new SharedArtifactAccessPartialError(created, failure);
    }
  }
  if (next.kind === 'public')
    return client.setPublic({
      artifactId: artifact.id,
      public: true,
      idempotencyKey: keys.keyFor(`public:${artifact.id}:on`),
    });
  let current = artifact;
  if (current.public.enabled)
    current = await client.setPublic({
      artifactId: current.id,
      public: false,
      idempotencyKey: keys.keyFor(`public:${current.id}:off`),
    });
  if (ownedBy(current, next)) return current;
  try {
    return await client.updateAudience({
      artifactId: current.id,
      audience: sharedArtifactAudienceFor(next),
      idempotencyKey: keys.keyFor(`audience:${current.id}:${choiceKey}`),
    });
  } catch (failure) {
    // The link went off but the owner didn't move: report the artifact as
    // it now is, so the panel stops saying anyone with the link can open it.
    if (current !== artifact)
      throw new SharedArtifactAccessPartialError(current, failure);
    throw failure;
  }
}
