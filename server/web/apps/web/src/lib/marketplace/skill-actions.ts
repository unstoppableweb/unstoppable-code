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
  /**
   * Pinned dependencies of the share snapshot that was actually saved. The
   * client renders its post-save nudge from this list — not from anything
   * captured at page load — so a republish between page load and save can
   * never produce stale setup guidance.
   */
  dependencies?: SkillDependency[];
  /** The viewer's two-factor proof is pending; nothing was saved (CAN-10454). */
  twoFactorRequired?: true;
}

/** Save a public skill's pinned snapshot using the current browser session. */
export async function saveSharedSkillAction(
  skillExternalId: string,
): Promise<SaveSharedSkillActionResult> {
  // CAN-10454: no caller in the app today, but a server action is reachable as
  // a raw POST, so it applies the same gate as its siblings.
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

/**
 * CAN-2361 v2 kebab Uninstall: removes the current user's saved copy of this
 * share's pinned version. Resolves whether a copy was removed; signed-out and
 * unknown-share cases quietly resolve false, and a pending two-factor proof
 * resolves its typed result with nothing removed (CAN-10454).
 */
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
