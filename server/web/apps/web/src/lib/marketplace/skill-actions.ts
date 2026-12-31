'use server';

import { headers } from 'next/headers';
import { resolveGatedWebSessionViewer } from '@/lib/plans/plan-web-session';
import {
  TWO_FACTOR_REQUIRED_RESULT,
  type UninstallShareActionResult,
} from '@/lib/marketplace/share-action-results';
import type { SkillDependency } from '@/lib/skills/skill-dependency-extractor';
import {
  saveSharedSkillCopy,
  SkillServiceError,
  uninstallSavedSharedSkillCopy,
} from '@/lib/skills/skill-service';
import { withServerActionLog } from '@/lib/observability/server-action';

const LOG_SCOPE = 'marketplace/skill-actions';

function isMappedActionError(error: unknown): boolean {
  return error instanceof SkillServiceError;
}

export interface SaveSharedSkillActionResult {
  ok: boolean;
  error?: string;
  dependencies?: SkillDependency[];
  twoFactorRequired?: true;
}

export async function saveSharedSkillAction(
  skillExternalId: string,
): Promise<SaveSharedSkillActionResult> {
  const viewer = await resolveGatedWebSessionViewer(await headers());
  if (viewer.status === 'two-factor-required') {
    return { ok: false, twoFactorRequired: true };
  }
  if (viewer.status === 'signed-out' || viewer.user.isAnonymous) {
    return { ok: false, error: 'You are not signed in' };
  }
  const { user } = viewer;

  try {
    const saved = await withServerActionLog(
      LOG_SCOPE,
      () => saveSharedSkillCopy(user.id, skillExternalId),
      { isExpected: isMappedActionError },
    );
    return { ok: true, dependencies: saved.pinnedDependencies };
  } catch (error) {
    if (error instanceof SkillServiceError) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: 'Unable to save this skill' };
  }
}

export async function uninstallSharedSkillAction(
  skillExternalId: string,
): Promise<UninstallShareActionResult> {
  const viewer = await resolveGatedWebSessionViewer(await headers());
  if (viewer.status === 'two-factor-required')
    return TWO_FACTOR_REQUIRED_RESULT;
  if (viewer.status === 'signed-out' || viewer.user.isAnonymous) return false;
  const { user } = viewer;
  try {
    return await withServerActionLog(
      LOG_SCOPE,
      () => uninstallSavedSharedSkillCopy(user.id, skillExternalId),
      { isExpected: isMappedActionError },
    );
  } catch {
    return false;
  }
}
