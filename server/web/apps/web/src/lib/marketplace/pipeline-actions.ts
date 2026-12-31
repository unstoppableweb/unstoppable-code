'use server';

import { headers } from 'next/headers';
import { resolveGatedWebSessionViewer } from '@/lib/plans/plan-web-session';
import {
  TWO_FACTOR_REQUIRED_RESULT,
  type UninstallShareActionResult,
} from '@/lib/marketplace/share-action-results';
import {
  PipelineServiceError,
  saveSharedPipelineCopy,
  uninstallSavedSharedPipelineCopy,
} from '@/lib/pipelines/pipeline-service';
import { withServerActionLog } from '@/lib/observability/server-action';

const LOG_SCOPE = 'marketplace/pipeline-actions';

function isMappedActionError(error: unknown): boolean {
  return error instanceof PipelineServiceError;
}

export interface SaveSharedPipelineActionResult {
  ok: boolean;
  error?: string;
  twoFactorRequired?: true;
}

export async function saveSharedPipelineAction(
  pipelineExternalId: string,
): Promise<SaveSharedPipelineActionResult> {
  const viewer = await resolveGatedWebSessionViewer(await headers());
  if (viewer.status === 'two-factor-required')
    return { ok: false, twoFactorRequired: true };
  if (viewer.status === 'signed-out' || viewer.user.isAnonymous)
    return { ok: false, error: 'You are not signed in' };
  const { user } = viewer;

  try {
    await withServerActionLog(
      LOG_SCOPE,
      () => saveSharedPipelineCopy(user.id, pipelineExternalId),
      { isExpected: isMappedActionError },
    );
    return { ok: true };
  } catch (error) {
    if (error instanceof PipelineServiceError) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: 'Unable to save this workflow' };
  }
}

export async function uninstallSharedPipelineAction(
  pipelineExternalId: string,
): Promise<UninstallShareActionResult> {
  const viewer = await resolveGatedWebSessionViewer(await headers());
  if (viewer.status === 'two-factor-required')
    return TWO_FACTOR_REQUIRED_RESULT;
  if (viewer.status === 'signed-out' || viewer.user.isAnonymous) return false;
  const { user } = viewer;
  try {
    return await withServerActionLog(
      LOG_SCOPE,
      () => uninstallSavedSharedPipelineCopy(user.id, pipelineExternalId),
      { isExpected: isMappedActionError },
    );
  } catch {
    return false;
  }
}
