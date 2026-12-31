'use server';

import { headers } from 'next/headers';
import { WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER } from '@canopy/protocol';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { resolveGatedWebSessionViewer } from '@/lib/plans/plan-web-session';
import {
  TWO_FACTOR_REQUIRED_RESULT,
  type UninstallShareActionResult,
} from '@/lib/marketplace/share-action-results';
import {
  installWorkspaceTemplateShare,
  uninstallWorkspaceTemplateShare,
  WorkspaceTemplateServiceError,
} from '@/lib/workspace-templates/workspace-template-service';
import { withServerActionLog } from '@/lib/observability/server-action';

const LOG_SCOPE = 'marketplace/template-actions';

function isMappedActionError(error: unknown): boolean {
  return error instanceof WorkspaceTemplateServiceError;
}

export type InstallWorkspaceTemplateFailureReason =
  | 'signed-out'
  | 'account-not-active'
  | 'two-factor-required'
  | 'content-changed'
  | 'failed';

export type InstallWorkspaceTemplateActionResult =
  | {
      ok: true;
      workspaceExternalId: string;
      unresolvedRefs: string[];
      alreadyInstalled: boolean;
    }
  | {
      ok: false;
      error: string;
      reason: InstallWorkspaceTemplateFailureReason;
    };

export async function installWorkspaceTemplateAction(
  shareExternalId: string,
  expectedContentHash: string,
): Promise<InstallWorkspaceTemplateActionResult> {
  const requestHeaders = await headers();
  const viewer = await resolveGatedWebSessionViewer(requestHeaders);
  if (viewer.status === 'two-factor-required') {
    return {
      ok: false,
      error: 'Complete two-factor verification to continue.',
      reason: 'two-factor-required',
    };
  }
  const sessionUser = viewer.sessionUser;
  const user = viewer.status === 'ok' ? viewer.user : null;
  if (!user || user.isAnonymous) {
    if (!sessionUser || sessionUser.isAnonymous) {
      return {
        ok: false,
        error: 'You are not signed in',
        reason: 'signed-out',
      };
    }
    if (sessionUser.status === 'PENDING') {
      return {
        ok: false,
        error: 'Your account is not active yet.',
        reason: 'account-not-active',
      };
    }
    if (sessionUser.status === 'INACTIVE') {
      return {
        ok: false,
        error: 'You are not signed in',
        reason: 'signed-out',
      };
    }
    return {
      ok: false,
      error: `Unable to add this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
      reason: 'failed',
    };
  }
  try {
    const result = await withServerActionLog(
      LOG_SCOPE,
      async () => {
        const brand = await getBrandForCurrentRequest();
        return installWorkspaceTemplateShare(
          user,
          brand.id,
          shareExternalId,
          expectedContentHash,
        );
      },
      { isExpected: isMappedActionError },
    );
    return { ok: true, ...result };
  } catch (error) {
    if (error instanceof WorkspaceTemplateServiceError) {
      return {
        ok: false,
        error: error.message,
        reason: error.code === 'content-changed' ? 'content-changed' : 'failed',
      };
    }
    return {
      ok: false,
      error: `Unable to add this ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER}.`,
      reason: 'failed',
    };
  }
}

export async function uninstallWorkspaceTemplateAction(
  shareExternalId: string,
): Promise<UninstallShareActionResult> {
  const viewer = await resolveGatedWebSessionViewer(await headers());
  if (viewer.status === 'two-factor-required')
    return TWO_FACTOR_REQUIRED_RESULT;
  if (viewer.status === 'signed-out' || viewer.user.isAnonymous) return false;
  const { user } = viewer;
  try {
    return await withServerActionLog(
      LOG_SCOPE,
      () => uninstallWorkspaceTemplateShare(user.id, shareExternalId),
      { isExpected: isMappedActionError },
    );
  } catch {
    return false;
  }
}
