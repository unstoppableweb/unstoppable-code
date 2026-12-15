import {
  agentActionError,
  agentActionFingerprint,
  agentActionIdempotencyKey,
  agentActionResult,
  portErrorResponse,
} from '../../action-support';
import type { AgentActionErrorCode } from '../../response';
import {
  defineAgentActionFamily,
  type AgentActionCall,
  type AgentActionDispatchOutput,
  type AgentActionFamily,
} from '../../surface/family';
import {
  SHARED_ARTIFACT_ACTION_TYPES,
  sharedArtifactActionSchema,
  type AgentSharedArtifactPublishRequest,
  type AgentSharedArtifactRepublishRequest,
  type SharedArtifactAction,
  type SharedArtifactListAudiencesOutcome,
  type SharedArtifactPublishAction,
  type SharedArtifactPublishOutcome,
  type SharedArtifactPublishRefusal,
  type SharedArtifactRepublishAction,
  type SharedArtifactRepublishOutcome,
  type SharedArtifactRepublishRefusal,
} from './actions';
import {
  sharedArtifactActionCatalog,
  sharedArtifactDispatchJsonSchema,
} from './catalog';

export {
  SHARED_ARTIFACT_ACTION_TYPES,
  SHARED_ARTIFACT_PUBLISH_REFUSALS,
  SHARED_ARTIFACT_REPUBLISH_REFUSALS,
  appAdvisorSharedArtifactActionSchema,
  sharedArtifactActionSchema,
  type AppAdvisorSharedArtifactAction,
  type AgentSharedArtifactAudience,
  type AgentSharedArtifactPublishRequest,
  type AgentSharedArtifactRepublishRequest,
  type AgentSharedArtifactSource,
  type SharedArtifactAction,
  type SharedArtifactAudienceOption,
  type SharedArtifactListAudiencesOutcome,
  type SharedArtifactPublishedAccess,
  type SharedArtifactPublishOutcome,
  type SharedArtifactPublishRefusal,
  type SharedArtifactRepublishOutcome,
  type SharedArtifactRepublishRefusal,
} from './actions';
export {
  appAdvisorSharedArtifactActionCatalog,
  sharedArtifactActionCatalog,
  sharedArtifactDispatchJsonSchema,
} from './catalog';

/**
 * The backend the `shared_artifact.*` actions run on: the host's publisher
 * and the hosted service, as the signed-in person. `republish` (CAN-8019)
 * also reads the host's trusted run context and the automation's grant
 * binding. Every publication outcome is a result; only a host that can't act
 * at all throws an `AgentPortError`.
 */
export interface AgentSharedArtifactsPort<H> {
  republish(
    request: AgentSharedArtifactRepublishRequest,
    idempotencyKey: string,
    call: AgentActionCall<H>,
  ): Promise<SharedArtifactRepublishOutcome>;
  publish(
    request: AgentSharedArtifactPublishRequest,
    idempotencyKey: string,
    call: AgentActionCall<H>,
  ): Promise<SharedArtifactPublishOutcome>;
  listAudiences(
    call: AgentActionCall<H>,
  ): Promise<SharedArtifactListAudiencesOutcome>;
}

type Refusal = {
  readonly code: AgentActionErrorCode;
  readonly message: string;
};

/** Each refusal's action error code and message. */
const REFUSALS: Readonly<
  Record<SharedArtifactRepublishRefusal | SharedArtifactPublishRefusal, Refusal>
> = {
  grantRequired: {
    code: 'authorization_conflict',
    message:
      'This call holds no grant to update that artifact. It works only in a run of an automation that was set up to keep this artifact updated.',
  },
  tooLarge: {
    code: 'validation_failed',
    message: 'The content is larger than 8 MiB, so nothing was published.',
  },
  unsupportedContent: {
    code: 'validation_failed',
    message:
      "The content can't be published to this artifact: it must be the artifact's kind and a supported file.",
  },
  audienceRequired: {
    code: 'validation_failed',
    message:
      'A new artifact needs an audience. Ask the person who should be able to open it (only them, a team, their organization, and whether anyone with the link may), then call again with audience and public.',
  },
  audienceUnavailable: {
    code: 'invalid_target',
    message:
      "This account can't move the artifact to that audience: a team or organization it can't share with, or only you on an artifact someone else created. Call shared_artifact.list_audiences for the teams and organizations it can.",
  },
  publicSharingDisabled: {
    code: 'authorization_conflict',
    message:
      "The organization doesn't allow public links, so the anyone-with-the-link URL is off. An Owner or Admin can allow public artifact sharing in the organization's settings.",
  },
  quotaExceeded: {
    code: 'quota_exceeded',
    message: 'The artifact storage quota is full, so nothing was published.',
  },
  publicationDisabled: {
    code: 'surface_unavailable',
    message:
      'Publishing shared artifacts is turned off on the server right now. Nothing is wrong with this automation; try a later run.',
  },
  takenDown: {
    code: 'invalid_target',
    message: 'This artifact was taken down and can no longer be updated.',
  },
  uploadNotReady: {
    code: 'execution_failed',
    message: 'The upload did not finish, so nothing was published.',
  },
  notFound: {
    code: 'not_found',
    message: "The source wasn't found in this chat's workspace.",
  },
  surface_unavailable: {
    code: 'surface_unavailable',
    message:
      'Shared artifacts are unavailable: the feature is off, nobody is signed in, or the service could not be reached.',
  },
  // Site folder refusals (CAN-8079): nothing was published in each case.
  entryMissing: {
    code: 'validation_failed',
    message:
      "The folder has no index.html at its top level, so it can't be published as a site.",
  },
  folderTooLarge: {
    code: 'validation_failed',
    message:
      'The folder has too many files or levels to publish as a site (at most 2,000 entries and 8 levels).',
  },
  tooManyPages: {
    code: 'validation_failed',
    message: 'The site has more than 50 pages, so nothing was published.',
  },
  invalidPagePath: {
    code: 'validation_failed',
    message:
      "A page's path can't be published: two pages differ only in case, or a path is too long or too deep.",
  },
  invalidPageEncoding: {
    code: 'validation_failed',
    message: "A page isn't valid UTF-8 text, so nothing was published.",
  },
  moduleImport: {
    code: 'validation_failed',
    message:
      'A script imports another file. Put the code in one script; scripts in a shared site cannot import other files.',
  },
  referenceOutsideFolder: {
    code: 'validation_failed',
    message:
      'A page, stylesheet, script, image or font is outside the shared folder. Move it into the folder.',
  },
  referenceNotFound: {
    code: 'validation_failed',
    message:
      "A page links a stylesheet, script, image or font that doesn't exist.",
  },
  assetLimitExceeded: {
    code: 'validation_failed',
    message:
      'A page has more than 32 images, or a stylesheet, script, image or font larger than 2 MiB.',
  },
  unsupportedReference: {
    code: 'validation_failed',
    message:
      "A page references a file that can't be inlined: only stylesheets, scripts, images and fonts can be.",
  },
};

/**
 * `shared_artifact.republish`: one new revision through an automation's
 * standing grant. `shared_artifact.publish`: a source published for the
 * audience the person chose, with no dialog. Both are keyed by the tool call
 * plus the payload's fingerprint, so a retried call replays and a later
 * call publishes again. `shared_artifact.list_audiences` reads the teams and
 * organizations the person can share with.
 */
export function createSharedArtifactActionFamily<H>(options: {
  port: AgentSharedArtifactsPort<H>;
}): AgentActionFamily<H> {
  return defineAgentActionFamily({
    id: 'shared-artifacts',
    types: SHARED_ARTIFACT_ACTION_TYPES,
    actionSchema: sharedArtifactActionSchema,
    supportedTypes: () => SHARED_ARTIFACT_ACTION_TYPES,
    catalog: sharedArtifactActionCatalog,
    dispatchJsonSchema: sharedArtifactDispatchJsonSchema,
    dispatch: async (action, call): Promise<AgentActionDispatchOutput> => {
      try {
        switch (action.type) {
          case 'shared_artifact.republish': {
            const outcome = await options.port.republish(
              republishRequestOf(action),
              publicationKey(action, call),
              call,
            );
            if (outcome.status === 'refused')
              return refusalResponse(call, outcome.reason, outcome.page);
            return agentActionResult(call, action.type, { ...outcome });
          }
          case 'shared_artifact.publish': {
            const outcome = await options.port.publish(
              publishRequestOf(action),
              publicationKey(action, call),
              call,
            );
            if (outcome.status === 'refused')
              return refusalResponse(call, outcome.reason, outcome.page, {
                ...(outcome.artifactId === undefined
                  ? {}
                  : { artifactId: outcome.artifactId }),
                ...(outcome.url === undefined ? {} : { url: outcome.url }),
                ...(outcome.contentPublished === true
                  ? { contentPublished: true }
                  : {}),
              });
            return agentActionResult(call, action.type, {
              ...outcome,
              access: { ...outcome.access },
            });
          }
          case 'shared_artifact.list_audiences': {
            const outcome = await options.port.listAudiences(call);
            if (outcome.status === 'refused')
              return refusalResponse(call, outcome.reason, undefined);
            // Team and organization names are what people typed.
            return agentActionResult(
              call,
              action.type,
              {
                status: outcome.status,
                audiences: outcome.audiences.map((option) => ({ ...option })),
                ...(outcome.truncated === true ? { truncated: true } : {}),
              },
              ['organizationName'],
            );
          }
        }
      } catch (error) {
        return portErrorResponse(call, action.type, error);
      }
    },
  });
}

function refusalResponse<H>(
  call: AgentActionCall<H>,
  reason: SharedArtifactRepublishRefusal | SharedArtifactPublishRefusal,
  page: string | undefined,
  published: {
    readonly artifactId?: string;
    readonly url?: string;
    readonly contentPublished?: true;
  } = {},
): AgentActionDispatchOutput {
  const refusal = REFUSALS[reason];
  const message =
    page === undefined ? refusal.message : `${refusal.message} Page: ${page}.`;
  return agentActionError(call, refusal.code, message, {
    result: {
      status: 'refused',
      reason,
      ...(page === undefined ? {} : { page }),
      ...published,
    },
  });
}

function republishRequestOf(
  action: SharedArtifactRepublishAction,
): AgentSharedArtifactRepublishRequest {
  return {
    ...(action.artifactId === undefined
      ? {}
      : { artifactId: action.artifactId }),
    source: action.source,
  };
}

function publishRequestOf(
  action: SharedArtifactPublishAction,
): AgentSharedArtifactPublishRequest {
  return {
    source: action.source,
    ...(action.title === undefined ? {} : { title: action.title }),
    ...(action.audience === undefined ? {} : { audience: action.audience }),
    ...(action.public === undefined ? {} : { public: action.public }),
  };
}

function publicationKey<H>(
  action: Exclude<
    SharedArtifactAction,
    { type: 'shared_artifact.list_audiences' }
  >,
  call: AgentActionCall<H>,
): string {
  return `${agentActionIdempotencyKey(action.type, call, action)}:${agentActionFingerprint(action)}`;
}
