import 'server-only';

export interface ReviewConnectionFacts {
  status: 'DISCONNECTED' | 'NEEDS_REAUTH' | 'ACTIVE';
  verifiedGeneration: number | null;
}

export interface ReviewTargetFacts {
  status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED';
  permissionsApproved: boolean;
  verificationGeneration: number;
}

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

export function installationIdNumber(decimal: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(decimal)) return null;
  const value = Number(decimal);
  return Number.isSafeInteger(value) ? value : null;
}
