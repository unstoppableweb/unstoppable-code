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
  sharedArtifactRepublishActionSchema,
  type AgentSharedArtifactRepublishRequest,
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
  SHARED_ARTIFACT_REPUBLISH_REFUSALS,
  sharedArtifactRepublishActionSchema,
  type AgentSharedArtifactRepublishRequest,
  type SharedArtifactRepublishOutcome,
  type SharedArtifactRepublishRefusal,
} from './actions';
export {
  sharedArtifactActionCatalog,
  sharedArtifactDispatchJsonSchema,
} from './catalog';

/**
 * The backend `shared_artifact.republish` runs on (CAN-8019): the host's
 * trusted run context, the automation's grant binding and the hosted
 * service. Every publication outcome is a result; only a host that can't act
 * at all throws an `AgentPortError`.
 */
export interface AgentSharedArtifactsPort<H> {
  republish(
    request: AgentSharedArtifactRepublishRequest,
    idempotencyKey: string,
    call: AgentActionCall<H>,
  ): Promise<SharedArtifactRepublishOutcome>;
}

/** Each refusal's action error code and message. */
const REFUSALS: Readonly<
  Record<
    SharedArtifactRepublishRefusal,
    { readonly code: AgentActionErrorCode; readonly message: string }
  >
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
 * standing grant. Keyed by the tool call plus the payload's fingerprint, so
 * a retried call replays and a later run's call publishes again.
 */
export function createSharedArtifactActionFamily<H>(options: {
  port: AgentSharedArtifactsPort<H>;
}): AgentActionFamily<H> {
  return defineAgentActionFamily({
    id: 'shared-artifacts',
    types: SHARED_ARTIFACT_ACTION_TYPES,
    actionSchema: sharedArtifactRepublishActionSchema,
    supportedTypes: () => SHARED_ARTIFACT_ACTION_TYPES,
    catalog: sharedArtifactActionCatalog,
    dispatchJsonSchema: sharedArtifactDispatchJsonSchema,
    dispatch: async (action, call): Promise<AgentActionDispatchOutput> => {
      try {
        const outcome = await options.port.republish(
          requestOf(action),
          publicationKey(action, call),
          call,
        );
        if (outcome.status === 'refused') {
          const refusal = REFUSALS[outcome.reason];
          const message =
            outcome.page === undefined
              ? refusal.message
              : `${refusal.message} Page: ${outcome.page}.`;
          return agentActionError(call, refusal.code, message, {
            result: {
              status: 'refused',
              reason: outcome.reason,
              ...(outcome.page === undefined ? {} : { page: outcome.page }),
            },
          });
        }
        return agentActionResult(call, action.type, { ...outcome });
      } catch (error) {
        return portErrorResponse(call, action.type, error);
      }
    },
  });
}

function requestOf(
  action: SharedArtifactRepublishAction,
): AgentSharedArtifactRepublishRequest {
  return {
    ...(action.artifactId === undefined
      ? {}
      : { artifactId: action.artifactId }),
    source: action.source,
  };
}

function publicationKey<H>(
  action: SharedArtifactRepublishAction,
  call: AgentActionCall<H>,
): string {
  return `${agentActionIdempotencyKey(action.type, call, action)}:${agentActionFingerprint(action)}`;
}
