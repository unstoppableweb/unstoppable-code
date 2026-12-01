'use server';

import { headers } from 'next/headers';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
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
  /**
   * Pinned dependencies of the share snapshot that was actually saved. The
   * client renders its post-save nudge from this list — not from anything
   * captured at page load — so a republish between page load and save can
   * never produce stale setup guidance.
   */
  dependencies?: SkillDependency[];
}

/** Save a public skill's pinned snapshot using the current browser session. */
export async function saveSharedSkillAction(
  skillExternalId: string,
): Promise<SaveSharedSkillActionResult> {
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user || user.isAnonymous) {
    return { ok: false, error: 'You are not signed in' };
  }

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

/**
 * CAN-2361 v2 kebab Uninstall: removes the current user's saved copy of this
 * share's pinned version. Resolves whether a copy was removed; signed-out and
 * unknown-share cases quietly resolve false.
 */
export async function uninstallSharedSkillAction(
  skillExternalId: string,
): Promise<boolean> {
  const user = await getCanopyApiUserForWebSession(await headers());
  if (!user || user.isAnonymous) return false;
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
