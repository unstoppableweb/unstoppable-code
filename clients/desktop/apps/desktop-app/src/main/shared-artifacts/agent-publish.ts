import type {
  AgentSharedArtifactAudience,
  SharedArtifactPublishedAccess,
  SharedArtifactPublishOutcome,
  SharedArtifactPublishRefusal,
} from '@canopy/agent-actions';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  type SharedArtifact,
} from '@canopy/protocol/canopy-core';
import {
  sharedArtifactSharePath,
  type SharedArtifactSource,
} from '@canopy/protocol/shared-artifacts';
import { SharedArtifactHostedError } from './hosted-client';
import type { SharedArtifactPublisher } from './publish';

/**
 * `shared_artifact.publish` in main: an agent publishes a source for the
 * audience the person chose, with no dialog. The first publish of a source
 * creates its artifact, public link included when asked, in one commit; a
 * later one revises the content and moves the access in place, so the link
 * never changes. Turning a link off comes before a narrower audience, as the
 * share panel orders it (`applySharedArtifactAccess`).
 */
export interface AgentPublishDeps {
  readonly publisher: Pick<
    SharedArtifactPublisher,
    'create' | 'revise' | 'findBySource'
  >;
  readonly updateAudience: (
    artifactId: string,
    audience: AgentSharedArtifactAudience,
    idempotencyKey: string,
  ) => Promise<SharedArtifact>;
  readonly setPublic: (
    artifactId: string,
    isPublic: boolean,
    idempotencyKey: string,
  ) => Promise<SharedArtifact>;
  /** The signed-in account's share link origin, or null. */
  readonly origin: () => Promise<string | null>;
}

export interface AgentPublishInput {
  readonly source: SharedArtifactSource;
  /** The file, folder or visual's own title, used when `title` is omitted. */
  readonly defaultTitle: string;
  readonly title?: string;
  readonly audience?: AgentSharedArtifactAudience;
  readonly public?: boolean;
  /** At most 200 printable characters; each step derives its own key. */
  readonly idempotencyKey: string;
}

const REFUSAL_BY_CODE: Readonly<Record<string, SharedArtifactPublishRefusal>> =
  {
    [SHARED_ARTIFACT_ERROR_CODES.tooLarge]: 'tooLarge',
    [SHARED_ARTIFACT_ERROR_CODES.unsupportedContent]: 'unsupportedContent',
    [SHARED_ARTIFACT_ERROR_CODES.quotaExceeded]: 'quotaExceeded',
    [SHARED_ARTIFACT_ERROR_CODES.publicationDisabled]: 'publicationDisabled',
    [SHARED_ARTIFACT_ERROR_CODES.publicSharingDisabled]:
      'publicSharingDisabled',
    [SHARED_ARTIFACT_ERROR_CODES.takenDown]: 'takenDown',
    [SHARED_ARTIFACT_ERROR_CODES.uploadNotReady]: 'uploadNotReady',
  };

/**
 * A publisher or hosted failure as a refusal. `audienceStep`: the call named
 * a team or organization, so a server `not_found` or `permission_denied`
 * means the account can't share there.
 */
export function agentPublishRefusalOf(
  error: unknown,
  audienceStep: boolean,
): { readonly reason: SharedArtifactPublishRefusal; readonly page?: string } {
  if (!(error instanceof SharedArtifactHostedError))
    return { reason: 'surface_unavailable' };
  if (error.detail !== undefined)
    return error.page === undefined
      ? { reason: error.detail }
      : { reason: error.detail, page: error.page };
  const byCode =
    error.code === undefined ? undefined : REFUSAL_BY_CODE[error.code];
  if (byCode !== undefined) return { reason: byCode };
  if (
    audienceStep &&
    (error.kind === 'not_found' || error.kind === 'permission_denied')
  )
    return { reason: 'audienceUnavailable' };
  if (error.kind === 'invalid_argument')
    return { reason: 'unsupportedContent' };
  return { reason: 'surface_unavailable' };
}

function hasAudience(
  artifact: SharedArtifact,
  audience: AgentSharedArtifactAudience,
): boolean {
  const { owner } = artifact;
  switch (audience.scope) {
    case 'private':
      return artifact.shareScope === 'private';
    case 'team':
      return (
        artifact.shareScope === 'team' &&
        owner.type === 'team' &&
        owner.teamId === audience.teamId
      );
    case 'organization':
      return (
        artifact.shareScope === 'organization' &&
        owner.type === 'organization' &&
        owner.organizationId === audience.organizationId
      );
  }
}

/** Who can open it now, by the share panel's General access rule. */
export function agentPublishedAccess(
  artifact: SharedArtifact,
): SharedArtifactPublishedAccess {
  if (
    artifact.public.enabled &&
    artifact.publicSharingAllowed &&
    artifact.takedown === null
  )
    return { audience: 'public' };
  const { owner } = artifact;
  if (artifact.shareScope === 'team' && owner.type === 'team')
    return { audience: 'team', id: owner.teamId, name: owner.name };
  if (artifact.shareScope === 'organization' && owner.type === 'organization')
    return {
      audience: 'organization',
      id: owner.organizationId,
      name: owner.name,
    };
  return { audience: 'private' };
}

export async function publishArtifactForAgent(
  input: AgentPublishInput,
  deps: AgentPublishDeps,
): Promise<SharedArtifactPublishOutcome> {
  const origin = await deps.origin();
  if (origin === null)
    return { status: 'refused', reason: 'surface_unavailable' };
  const urlOf = (artifactId: string): string =>
    new URL(sharedArtifactSharePath(artifactId), origin).href;
  const audienceStep =
    input.audience !== undefined && input.audience.scope !== 'private';

  let existing: SharedArtifact | null;
  try {
    existing = await deps.publisher.findBySource(input.source);
  } catch (error) {
    return { status: 'refused', ...agentPublishRefusalOf(error, false) };
  }

  if (existing === null) {
    if (input.audience === undefined)
      return { status: 'refused', reason: 'audienceRequired' };
    let created: SharedArtifact;
    try {
      created = await deps.publisher.create({
        source: input.source,
        title: input.title ?? input.defaultTitle,
        audience: input.audience,
        public: input.public === true,
        idempotencyKey: `${input.idempotencyKey}:create`,
      });
    } catch (error) {
      return {
        status: 'refused',
        ...agentPublishRefusalOf(error, audienceStep),
      };
    }
    return answer('created', created, urlOf(created.id));
  }

  if (existing.takedown !== null)
    return {
      status: 'refused',
      reason: 'takenDown',
      artifactId: existing.id,
      url: urlOf(existing.id),
    };
  let current: SharedArtifact;
  try {
    current = await deps.publisher.revise({
      artifactId: existing.id,
      source: input.source,
      idempotencyKey: `${input.idempotencyKey}:revise`,
    });
  } catch (error) {
    return {
      status: 'refused',
      ...agentPublishRefusalOf(error, false),
      artifactId: existing.id,
      url: urlOf(existing.id),
    };
  }
  const contentPublished =
    current.latestRevision.revisionNumber !==
    existing.latestRevision.revisionNumber;
  let changed = contentPublished;
  let step: 'public-off' | 'audience' | 'public-on' = 'public-off';
  // "Only me" means only me: narrowing to private turns an existing link off.
  // `public: true` with a private audience deliberately keeps it on, as the
  // share panel allows an owner-only artifact with a public link.
  const turnLinkOff =
    input.public === false ||
    (input.public === undefined && input.audience?.scope === 'private');
  try {
    // The link goes off before the audience narrows, so it is never public
    // under an owner the person didn't choose.
    if (turnLinkOff && current.public.enabled) {
      current = await deps.setPublic(
        current.id,
        false,
        `${input.idempotencyKey}:public-off`,
      );
      changed = true;
    }
    step = 'audience';
    if (input.audience !== undefined && !hasAudience(current, input.audience)) {
      current = await deps.updateAudience(
        current.id,
        input.audience,
        `${input.idempotencyKey}:audience`,
      );
      changed = true;
    }
    step = 'public-on';
    if (input.public === true && !current.public.enabled) {
      current = await deps.setPublic(
        current.id,
        true,
        `${input.idempotencyKey}:public-on`,
      );
      changed = true;
    }
  } catch (error) {
    // Only the audience step's not_found or permission_denied is the
    // audience's (a team or organization it can't reach, or a move to private
    // only the creator may make); a public-link step's is not.
    return {
      status: 'refused',
      ...agentPublishRefusalOf(error, step === 'audience'),
      artifactId: current.id,
      url: urlOf(current.id),
      ...(contentPublished ? { contentPublished: true as const } : {}),
    };
  }
  return answer(changed ? 'updated' : 'unchanged', current, urlOf(current.id));
}

function answer(
  status: 'created' | 'updated' | 'unchanged',
  artifact: SharedArtifact,
  url: string,
): SharedArtifactPublishOutcome {
  return {
    status,
    artifactId: artifact.id,
    title: artifact.title,
    revisionNumber: artifact.latestRevision.revisionNumber,
    url,
    access: agentPublishedAccess(artifact),
    ...(artifact.public.enabled && !artifact.publicSharingAllowed
      ? { publicLinkPaused: true as const }
      : {}),
  };
}
