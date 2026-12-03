import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import type {
  CORE_INTEGRATION_CREDENTIAL_CLEAR_ERROR_CODES,
  CORE_INTEGRATION_CREDENTIAL_SET_ERROR_CODES,
  CoreIntegrationCredentialResult,
} from '@canopy/protocol/canopy-core/core';
import type {
  CredentialReadFailure,
  CredentialSaveResult,
} from '@canopy/desktop-shared/types';
import { gitHubCredentialStateResetFailure } from './github-credential-state-reset-outcome';

// Typed internal set/clear outcomes behind the retained GitHub and Linear save
// channels. They reuse the defined `core.integration.credential.set|clear`
// result and codes, but are not registered: Electron never serves credential
// writes on its dispatcher.

type CredentialKind = CoreIntegrationCredentialResult['credentialKind'];
type CredentialWriteCode =
  | (typeof CORE_INTEGRATION_CREDENTIAL_SET_ERROR_CODES)[number]
  | (typeof CORE_INTEGRATION_CREDENTIAL_CLEAR_ERROR_CODES)[number];

export type CredentialSaveOutcome =
  | { ok: true; value: CoreIntegrationCredentialResult }
  /** The writer threw; the legacy channel returns a failure value. */
  | {
      ok: false;
      committed: false;
      error: CanopyErrorPayload;
      cause: unknown;
      storageFailure: CredentialReadFailure | null;
    }
  /** The writer committed `value`; a later step threw and legacy rejects. */
  | {
      ok: false;
      committed: true;
      value: CoreIntegrationCredentialResult;
      error: CanopyErrorPayload;
      cause: unknown;
    };

type WriteOutcome = Exclude<CredentialSaveOutcome, { committed: true }>;

/** The handler's own classifier: a closed secure-storage record, or null. */
type StorageFailureClassifier = (
  error: unknown,
) => CredentialReadFailure | null;

export interface GitHubPatSaveSteps {
  /** The legacy-first writer; it also starts the daemon write-through. */
  save: (token: string) => Promise<void>;
  storageFailure: StorageFailureClassifier;
  resetCredentialState: () => void;
  refreshFeatureFlags: () => void;
}

export interface LinearTokenSaveSteps {
  /** The legacy writer; it trims, and clears a blank token. */
  save: (token: string) => Promise<void>;
  storageFailure: StorageFailureClassifier;
  invalidateCache: () => void;
}

const WRITE_MESSAGES: Record<CredentialWriteCode, string> = {
  'core.integration.credential.storageUnavailable':
    'Secure storage is unavailable.',
  'core.integration.credential.writeFailed': "Couldn't save the credential.",
  'core.integration.credential.removeFailed': "Couldn't remove the credential.",
};

function writeFailurePayload(code: CredentialWriteCode): CanopyErrorPayload {
  return {
    kind: 'unavailable',
    message: WRITE_MESSAGES[code],
    code,
    // A clear removes the legacy file first, so it can stop partway.
    details: { effects: 'unknown' },
    retry: { kind: 'never' },
  };
}

function followUpFailurePayload(): CanopyErrorPayload {
  return {
    kind: 'internal',
    message: 'The credential was saved, but a follow-up step failed.',
    details: { committed: true },
    retry: { kind: 'never' },
  };
}

async function captureWrite(
  credentialKind: CredentialKind,
  action: 'set' | 'clear',
  write: () => Promise<void>,
  classify: StorageFailureClassifier,
): Promise<WriteOutcome> {
  try {
    await write();
  } catch (cause) {
    const storageFailure = classify(cause);
    return {
      ok: false,
      committed: false,
      cause,
      storageFailure,
      error: writeFailurePayload(
        storageFailure
          ? 'core.integration.credential.storageUnavailable'
          : action === 'set'
            ? 'core.integration.credential.writeFailed'
            : 'core.integration.credential.removeFailed',
      ),
    };
  }
  return {
    ok: true,
    value: { credentialKind, configured: action === 'set' },
  };
}

/** A falsy token clears; anything else, whitespace included, is set as entered. */
export async function captureGitHubPatSave(
  token: string,
  steps: GitHubPatSaveSteps,
): Promise<CredentialSaveOutcome> {
  const written = await captureWrite(
    'github.pat',
    token ? 'set' : 'clear',
    () => steps.save(token),
    steps.storageFailure,
  );
  if (!written.ok) return written;
  // After the commit nothing changes `configured`; a throw here is reported
  // beside the committed value, never as a write failure.
  try {
    steps.resetCredentialState();
  } catch (cause) {
    return {
      ok: false,
      committed: true,
      value: written.value,
      cause,
      error: gitHubCredentialStateResetFailure(
        'core.integration.github.resetFailed',
        { committed: true, effects: 'unknown' },
      ),
    };
  }
  try {
    steps.refreshFeatureFlags();
  } catch (cause) {
    return {
      ok: false,
      committed: true,
      value: written.value,
      cause,
      error: followUpFailurePayload(),
    };
  }
  return written;
}

/** Trims, then clears a blank token. A non-string fails before any write. */
export async function captureLinearTokenSave(
  token: string,
  steps: LinearTokenSaveSteps,
): Promise<CredentialSaveOutcome> {
  let action: 'set' | 'clear';
  try {
    // IPC arguments are unchecked: a non-string throws here, as the writer's
    // own trim did, and keeps the generic legacy failure.
    action = token.trim() ? 'set' : 'clear';
  } catch (cause) {
    const storageFailure = steps.storageFailure(cause);
    return {
      ok: false,
      committed: false,
      cause,
      storageFailure,
      error: storageFailure
        ? writeFailurePayload('core.integration.credential.storageUnavailable')
        : {
            kind: 'invalid_argument',
            message: 'The credential must be a string.',
            details: { effects: 'none' },
            retry: { kind: 'never' },
          },
    };
  }
  const written = await captureWrite(
    'linear.apiToken',
    action,
    () => steps.save(token),
    steps.storageFailure,
  );
  if (!written.ok) return written;
  try {
    steps.invalidateCache();
  } catch (cause) {
    return {
      ok: false,
      committed: true,
      value: written.value,
      cause,
      error: followUpFailurePayload(),
    };
  }
  return written;
}

/**
 * The retained channels' value: success, the storage failure record or the
 * generic failure. A throw after the commit rejects with its own error, as
 * before. `report` runs only for a write that did not commit.
 */
export function projectCredentialSaveOutcome(
  outcome: CredentialSaveOutcome,
  report: (
    cause: unknown,
    storageFailure: CredentialReadFailure | null,
  ) => void,
): CredentialSaveResult {
  if (outcome.ok) return { success: true };
  if (outcome.committed) throw outcome.cause;
  report(outcome.cause, outcome.storageFailure);
  return (
    outcome.storageFailure ?? {
      success: false,
      error: "Couldn't save credentials.",
    }
  );
}
