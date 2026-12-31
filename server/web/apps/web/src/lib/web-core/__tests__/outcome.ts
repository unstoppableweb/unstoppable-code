import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';

export type Outcome<Result> =
  | { readonly ok: true; readonly result: Result }
  | { readonly ok: false; readonly error: CanopyErrorPayload };

export async function outcome<Result>(
  answer: Promise<Result>,
): Promise<Outcome<Result>> {
  try {
    return { ok: true, result: await answer };
  } catch (error) {
    if (!(error instanceof WebCoreError)) throw error;
    return { ok: false, error: error.payload };
  }
}

export function cloudWorktreeSummary(
  overrides: Partial<CloudWorktreeSummaryDto> = {},
): CloudWorktreeSummaryDto {
  return {
    externalId: 'wt-1',
    workspaceId: 'ws-1',
    label: null,
    hidden: false,
    state: 'READY',
    stateError: null,
    lifecycle: 'active',
    lifecycleRevision: 2,
    revision: 5,
    createdAtMs: Date.UTC(2026, 9, 1),
    lastActivityAtMs: null,
    archivedAtMs: null,
    expiresAtMs: null,
    coreSandboxId: 'sandbox-1',
    sandboxRevision: 1,
    repositories: [
      {
        externalId: 'repo-row-1',
        workspaceRepositoryId: 'workspace-repo-1',
        repoId: 'mount-1',
        fullName: 'acme/app',
        branchName: 'feature/one',
        baseBranch: 'main',
        baseSha: 'b'.repeat(40),
        headSha: 'c'.repeat(40),
        upstreamRef: null,
        checkoutState: 'READY',
        checkoutError: null,
        lastArchiveOutcome: null,
        checkpoint: null,
        lastPullRequest: null,
      },
    ],
    archive: null,
    recovery: null,
    ...overrides,
  };
}

export function webCoreTestSession(userId: number): WebCoreSession {
  return {
    auth: { kind: 'browser', sessionId: 1 },
    brandId: 'canopy',
    principalId: `user:u-${userId}`,
    user: {
      id: userId,
      externalId: `u-${userId}`,
      name: 'Test user',
      email: 'user@example.com',
      emailVerified: true,
      image: null,
      role: 'user',
      status: 'active',
      twoFactorEnabled: false,
      isAnonymous: false,
      inviteLimit: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      personalOrganizationId: null,
      personalOrganizationExternalId: null,
      organizationExternalIds: [],
      organizationTeamExternalIds: [],
    },
    request: new Request('https://example.com'),
  };
}
