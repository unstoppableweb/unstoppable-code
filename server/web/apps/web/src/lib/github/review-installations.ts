// ---------------------------------------------------------------------------
// GitHub App installations that can post packaged code reviews, shared by the
// code review approval policy service and the review publisher so both agree
// on which personal installation targets are usable.
// ---------------------------------------------------------------------------

import 'server-only';

/** The connection fields usability depends on. */
export interface ReviewConnectionFacts {
  status: 'DISCONNECTED' | 'NEEDS_REAUTH' | 'ACTIVE';
  verifiedGeneration: number | null;
}

/** The target fields usability depends on. */
export interface ReviewTargetFacts {
  status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED';
  permissionsApproved: boolean;
  verificationGeneration: number;
}

/**
 * A personal installation target the App may write through: the connection
 * is ACTIVE, the target is ACTIVE with the App's permissions approved, and its
 * evidence is from the connection's current verified generation.
 */
export function isUsableReviewTarget(
  connection: ReviewConnectionFacts,
  target: ReviewTargetFacts,
): boolean {
  return (
    connection.status === 'ACTIVE' &&
    connection.verifiedGeneration !== null &&
    target.status === 'ACTIVE' &&
    target.permissionsApproved &&
    target.verificationGeneration === connection.verifiedGeneration
  );
}

/**
 * A stored decimal installation id as the number the App client mints with,
 * or `null` when it is not a canonical positive safe integer.
 */
export function installationIdNumber(decimal: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(decimal)) return null;
  const value = Number(decimal);
  return Number.isSafeInteger(value) ? value : null;
}
