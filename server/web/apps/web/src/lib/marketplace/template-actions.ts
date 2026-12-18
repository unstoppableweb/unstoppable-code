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

/**
 * Why the failure arm is discriminated rather than a pair of booleans.
 *
 * Each value routes the caller somewhere different, and two of them used to be
 * indistinguishable:
 *
 * - `signed-out`         → sign in (no session, a browser guest, or a session
 *   that is not merely waiting to be activated — INACTIVE included, since both
 *   the protected layout and `/pending` bounce INACTIVE straight to `/login`
 *   and routing it to `/pending` would only produce a nested pending→login
 *   detour with no activation to wait for).
 * - `account-not-active` → the visitor HAS a session and it is specifically
 *   PENDING: not usable yet, but on its way. `getCanopyApiUserForWebSession`
 *   returns `null` for this and `signed-out` alike, so before this discriminant
 *   existed a PENDING signup was pushed back to `/login` while already signed
 *   in — a dead end, since `/login` renders the form rather than bouncing when
 *   a callbackURL is set.
 * - `content-changed`    → the Blueprint was edited after the visitor reviewed
 *   it. Send them back to the lander to re-read it; do not retry silently.
 * - `failed`             → everything else, including transient 409s.
 */
export type InstallWorkspaceTemplateFailureReason =
  | 'signed-out'
  | 'account-not-active'
  // The viewer's two-factor proof is pending: nothing was installed, and the
  // client reloads into the protected route's verify step (CAN-10454).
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
  // Resolved ONCE and threaded through. `getCanopyApiUserForWebSession` reads
  // the session itself when `sessionUser` is omitted, so calling it and then
  // reading the session again to classify the failure would pay for two Better
  // Auth reads plus two org-including user queries — and, per that option's own
  // docs, would reach its verdict against a separately resolved principal. It
  // also interleaves badly here: `getFreshSessionUser` lazily activates PENDING
  // signups, so a user activated by the SECOND read would still be reported
  // `account-not-active`.
  // The gate checks the account, then the two-factor proof, in the protected
  // route's order (CAN-10454); a signed-out answer keeps the session it read.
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
    // Anonymous guests group with signed-out: they hold a session, but not one
    // that can own an installed workspace.
    if (!sessionUser || sessionUser.isAnonymous) {
      return {
        ok: false,
        error: 'You are not signed in',
        reason: 'signed-out',
      };
    }
    // Waiting to be activated. `account-not-active` routes to `/pending`, which
    // is only somewhere to wait when an activation is actually coming.
    if (sessionUser.status === 'PENDING') {
      return {
        ok: false,
        error: 'Your account is not active yet.',
        reason: 'account-not-active',
      };
    }
    // Deactivated. Both the protected layout and `/pending` bounce INACTIVE to
    // `/login`, so sign-in genuinely is the recovery path here.
    if (sessionUser.status === 'INACTIVE') {
      return {
        ok: false,
        error: 'You are not signed in',
        reason: 'signed-out',
      };
    }
    // ACTIVE but unresolvable by the bridge — the row was deleted or
    // deactivated between the two reads, or the read failed transiently — plus
    // anything a future status enum adds.
    //
    // `signed-out` is the dangerous default here, not the safe one: it sends
    // the visitor to `/login?callbackURL=…`, which renders the form rather than
    // bouncing when a callbackURL is set, so an already-signed-in visitor loops
    // sign-in → `/auth-complete` → here → `/login` with no exit. A real session
    // that signing in cannot fix must never be sent to a sign-in form, so the
    // unknown case lands on the terminal arm: the error is shown in place with
    // a retry.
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
