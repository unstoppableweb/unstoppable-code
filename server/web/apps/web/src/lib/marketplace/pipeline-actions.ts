'use server';

import { headers } from 'next/headers';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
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
}

/** Save a public pipeline snapshot using the current browser session. */
export async function saveSharedPipelineAction(
  pipelineExternalId: string,
): Promise<SaveSharedPipelineActionResult> {
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user || user.isAnonymous)
    return { ok: false, error: 'You are not signed in' };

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

/** CAN-2361 v2 kebab Uninstall — see the skills counterpart. */
export async function uninstallSharedPipelineAction(
  pipelineExternalId: string,
): Promise<boolean> {
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user || user.isAnonymous) return false;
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
