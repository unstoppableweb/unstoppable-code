import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  AI_CREDITS_WORK_OWNER_HEADER,
  type WorkOwner,
} from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  AutoModelRoutingRequestV1,
  AutoModelRoutingResponseV1,
} from '@canopy/protocol/model-routing';
import {
  MODEL_ROUTING_PATH,
  MODEL_ROUTING_TIMEOUT_MS,
  resolveAutoModel,
  type AutoModelResolution,
} from '@canopy/core-runtime/node/chat/model-routing';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { getFeatureFlagService } from '../feature-flags/service';

const ROUTING_FLAG = CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key;

export function resolveDesktopAutoModel(
  request: AutoModelRoutingRequestV1,
  options: { signal?: AbortSignal; workOwner?: WorkOwner } = {},
): Promise<AutoModelResolution> {
  const { signal, workOwner } = options;
  return resolveAutoModel(
    request,
    {
      enabled: () => getFeatureFlagService().isEnabled(ROUTING_FLAG),
      onDisabled: (listener) =>
        getFeatureFlagService().onSnapshotChanged((snapshot) => {
          if (snapshot.values[ROUTING_FLAG] !== true) listener();
        }),
      credentials: resolveCanopyCloudCredentialContext,
      post: (body, credentials) =>
        requestCanopyCloudJson<AutoModelRoutingResponseV1>(MODEL_ROUTING_PATH, {
          method: 'POST',
          body: JSON.stringify(body),
          credentialContext: credentials,
          timeoutMs: MODEL_ROUTING_TIMEOUT_MS,
          ...(workOwner
            ? {
                headers: {
                  [AI_CREDITS_WORK_OWNER_HEADER]:
                    serializeWorkspaceContext(workOwner),
                },
              }
            : {}),
          ...(signal ? { signal } : {}),
        }),
      inProgress: (error) =>
        error instanceof CanopyCloudClientError &&
        error.serverCode === 'model_routing_in_progress'
          ? {
              ...(error.retryAfterMs !== undefined && {
                retryAfterMs: error.retryAfterMs,
              }),
            }
          : undefined,
    },
    signal,
  );
}
