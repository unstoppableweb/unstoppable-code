import type { LinearStatus } from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_GRANTS,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  type CanopyCallerDescriptor,
  type CoreIntegrationIssueTrackerCredentialCheckResult,
  type CoreIntegrationIssueTrackerIssueReadResult,
  type CoreIntegrationIssueTrackerKeyPrefixesListResult,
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
import { readLinearPreviewScopeOnDaemon } from './daemon-integration-connections-route';
import {
  listIssueTrackerKeyPrefixesOnDaemon,
  readIssueTrackerIssueOnDaemon,
} from './daemon-issue-tracker-read-route';
import { checkStoredLinearTokenInDaemon } from './daemon-linear-issue-search-route';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { issuePreviewOf } from './issue-tracker-preview-dispatch';
import { preserveRuntimeCauseError } from './runtime-cause-error';

const LINEAR_SECRET_MAX_LENGTH = 16384;
const LINEAR_UNREACHABLE = 'Couldn’t reach Linear.';

export async function validateLinearTokenForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
  token: string,
): Promise<LinearStatus> {
  const secret = token.trim();
  if (!secret) return { authenticated: false, displayName: null, error: null };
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

export async function validateStoredLinearTokenForIpc(
  caller: CanopyCallerDescriptor,
): Promise<LinearStatus> {
  if (remoteBridgeOfCaller(caller) !== null) return LINEAR_NOT_SIGNED_IN;
  const verdict = await checkStoredLinearTokenInDaemon().catch(
    (): CoreIntegrationIssueTrackerCredentialCheckResult => ({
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

async function currentLinearScope(): Promise<string | null> {
  return (await readLinearPreviewScopeOnDaemon()).scope;
}

export async function readLinearIssueForIpc(
  request: LinearIssuePreviewRequest,
): Promise<LinearIssuePreviewResult> {
  let result: CoreIntegrationIssueTrackerIssueReadResult;
  try {
    result = await readIssueTrackerIssueOnDaemon({
      providerId: LINEAR_ISSUE_TRACKER_PROVIDER_ID,
      identifier: request.identifier,
      ...(request.workspaceSlug === undefined
        ? {}
        : { site: request.workspaceSlug }),
    });
  } catch {
    return { status: 'failed' };
  }
  return issuePreviewOf(result);
}

export async function readLinearTeamKeysForIpc(): Promise<LinearTeamKeysResult> {
  let result: CoreIntegrationIssueTrackerKeyPrefixesListResult;
  try {
    result = await listIssueTrackerKeyPrefixesOnDaemon({
      providerId: LINEAR_ISSUE_TRACKER_PROVIDER_ID,
    });
  } catch {
    const scope = await currentLinearScope();
    return scope === null
      ? { status: 'disconnected' }
      : { status: 'failed', scope };
  }
  return result.status === 'excluded' ? { status: 'disconnected' } : result;
}
