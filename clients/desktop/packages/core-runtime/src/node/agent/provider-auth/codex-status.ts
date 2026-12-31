import type { CoreProviderAuthStatus } from '@canopy/protocol/canopy-core';
import { fingerprintProviderAuthStatus } from './state';

// Select only the display fields from account/read. In particular, do not
// retain userId, workspaceRouting, credential data or provider diagnostics.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function displayText(value: unknown, limit: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > limit)
    throw new Error('Invalid Codex account field.');
  return value;
}

export async function buildCodexAuthStatus(
  payload: unknown,
  apiKeyRevision: () => Promise<string>,
): Promise<CoreProviderAuthStatus> {
  if (!isRecord(payload) || typeof payload.requiresOpenaiAuth !== 'boolean')
    throw new Error('Invalid Codex account response.');
  const { account, requiresOpenaiAuth } = payload;
  if (account === null) {
    // A custom provider may need no OpenAI login. Reporting a logout here
    // could switch a working account onto a billable credits lane.
    return {
      authenticated: false,
      accountLabel: null,
      detail: null,
      accountEmail: null,
      planType: null,
      accountKind: 'unknown',
      error: requiresOpenaiAuth
        ? 'Codex is not authenticated.'
        : 'Codex authentication status is unknown.',
      authFingerprint: requiresOpenaiAuth ? 'unauthenticated' : null,
      ...(!requiresOpenaiAuth && { probeFailed: true, probeRetryable: false }),
    };
  }
  if (!isRecord(account)) throw new Error('Invalid Codex account.');
  let status: CoreProviderAuthStatus;
  switch (account.type) {
    case 'chatgpt': {
      const email = displayText(account.email, 512);
      const plan = displayText(account.planType, 128) ?? 'unknown';
      status = {
        authenticated: true,
        error: null,
        accountLabel: email,
        accountEmail: email,
        detail: plan,
        planType: plan,
        workspaceName: displayText(account.workspaceName, 4096),
        accountKind: 'subscription',
      };
      break;
    }
    case 'apiKey':
    case 'amazonBedrock':
      status = {
        authenticated: true,
        error: null,
        accountLabel: account.type === 'apiKey' ? 'API key' : 'Amazon Bedrock',
        accountEmail: null,
        detail: null,
        planType: null,
        accountKind: account.type === 'apiKey' ? 'api_key' : 'bedrock',
      };
      break;
    default:
      throw new Error('Unknown Codex account kind.');
  }
  const identity = fingerprintProviderAuthStatus(status);
  status.authFingerprint =
    account.type === 'apiKey'
      ? `${identity}:api-key:${await apiKeyRevision()}`
      : identity;
  return status;
}
