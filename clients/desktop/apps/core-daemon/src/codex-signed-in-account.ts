import { readCodexSavedAccount } from '@canopy/core-platform/codex-saved-account';
import type { CoreProviderAuthSnapshot } from '@canopy/protocol/canopy-core';

export interface CodexSignedInAccount {
  readonly saved: string | null | undefined;
  readonly recorded: string | null | undefined;
}

function recordedAccount(
  snapshot: CoreProviderAuthSnapshot,
): string | null | undefined {
  const { lastConfirmedStatus, confirmedFingerprint } =
    snapshot.providers.codex;
  if (!lastConfirmedStatus) return undefined;
  return lastConfirmedStatus.authenticated
    ? (confirmedFingerprint ?? undefined)
    : null;
}

export async function readCodexSignedInAccount(ports: {
  readonly home: () => string | null;
  readonly snapshot: () => CoreProviderAuthSnapshot;
}): Promise<CodexSignedInAccount> {
  return {
    saved: await readCodexSavedAccount(ports.home()),
    recorded: recordedAccount(ports.snapshot()),
  };
}

export function codexAccountLost(
  before: CodexSignedInAccount,
  now: CodexSignedInAccount,
): boolean {
  return (['saved', 'recorded'] as const).some(
    (source) =>
      typeof before[source] === 'string' &&
      now[source] !== undefined &&
      now[source] !== before[source],
  );
}
