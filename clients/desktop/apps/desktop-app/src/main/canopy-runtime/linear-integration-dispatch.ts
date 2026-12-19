import type { LinearStatus } from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_GRANTS,
  LINEAR_INTEGRATION_ID,
  type CanopyCallerDescriptor,
  type CoreIntegrationLinearCredentialCheckResult,
} from '@canopy/protocol/canopy-core';
import type {
  LinearIssuePreviewRequest,
  LinearIssuePreviewResult,
  LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import {
  captureLinearForLegacyIpc,
  INVALID_LINEAR_TOKEN,
  type CoreIntegrationDispatcher,
} from './core-integration-adapter';
import { checkStoredLinearTokenInDaemon } from './daemon-linear-issue-search-route';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { preserveRuntimeCauseError } from './runtime-cause-error';

/*
 * The `core.integration.*` projections behind the Linear validate and
 * reference-preview channels. Each call holds only its own grant and returns
 * the legacy result the host captured, byte for byte.
 */

const LINEAR_SECRET_MAX_LENGTH = 16384;
// The saved key's check could not reach Linear; the row offers Check again.
const LINEAR_UNREACHABLE = 'Couldn’t reach Linear.';

/** `settings:validate-linear-token`: probes the candidate, storing nothing. */
export async function validateLinearTokenForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
  token: string,
): Promise<LinearStatus> {
  // Trimmed once, as the legacy handler sent it to Linear.
  const secret = token.trim();
  if (!secret) return { authenticated: false, displayName: null, error: null };
  // Linear refused a candidate this long before; the secret bound would throw.
  if (secret.length > LINEAR_SECRET_MAX_LENGTH)
    return {
      authenticated: false,
      displayName: null,
      error: INVALID_LINEAR_TOKEN,
    };
  return preserveRuntimeCauseError(
    captureLinearForLegacyIpc('validation', () =>
      dispatcher.instruction(
        'core.integration.credential.validate',
        { credentialKind: 'linear.apiToken', secret },
        { caller: { ...caller, grants: [CORE_INTEGRATION_GRANTS.write] } },
      ),
    ),
  );
}

const LINEAR_NOT_SIGNED_IN: LinearStatus = {
  authenticated: false,
  displayName: null,
  error: null,
};

/**
 * `settings:validate-linear-token` with no token (CAN-10582): the saved key's
 * verdict from core-daemon. A paired Remote Control device may not use the
 * saved key, so it reads as not signed in, as before.
 */
export async function validateStoredLinearTokenForIpc(
  caller: CanopyCallerDescriptor,
  check: () => Promise<CoreIntegrationLinearCredentialCheckResult> = checkStoredLinearTokenInDaemon,
): Promise<LinearStatus> {
  if (remoteBridgeOfCaller(caller) !== null) return LINEAR_NOT_SIGNED_IN;
  const verdict = await check().catch(
    (): CoreIntegrationLinearCredentialCheckResult => ({
      valid: false,
      errorKind: 'unreachable',
    }),
  );
  if (verdict.valid)
    return {
      authenticated: true,
      displayName: verdict.displayName ?? '',
      error: null,
    };
  if (verdict.errorKind === 'absent') return LINEAR_NOT_SIGNED_IN;
  return {
    authenticated: false,
    displayName: null,
    error:
      verdict.errorKind === 'unreachable'
        ? LINEAR_UNREACHABLE
        : INVALID_LINEAR_TOKEN,
  };
}

/** `reference-preview:linear-issue`: one issue through `resource.get`. */
export async function readLinearIssueForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
  request: LinearIssuePreviewRequest,
): Promise<LinearIssuePreviewResult> {
  return preserveRuntimeCauseError(
    captureLinearForLegacyIpc('issue', () =>
      dispatcher.query(
        'core.integration.resource.get',
        {
          integrationId: LINEAR_INTEGRATION_ID,
          resourceId: request.identifier,
          ...(request.workspaceSlug === undefined
            ? {}
            : { workspaceSlug: request.workspaceSlug }),
        },
        { caller: { ...caller, grants: [CORE_INTEGRATION_GRANTS.read] } },
      ),
    ),
  );
}

/** `reference-preview:linear-teams`: the team keys through `resource.list`. */
export async function readLinearTeamKeysForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
): Promise<LinearTeamKeysResult> {
  return preserveRuntimeCauseError(
    captureLinearForLegacyIpc('teams', () =>
      dispatcher.query(
        'core.integration.resource.list',
        {
          integrationId: LINEAR_INTEGRATION_ID,
          kinds: ['team'],
          query: null,
          cursor: null,
          limit: 200,
        },
        { caller: { ...caller, grants: [CORE_INTEGRATION_GRANTS.read] } },
      ),
    ),
  );
}
