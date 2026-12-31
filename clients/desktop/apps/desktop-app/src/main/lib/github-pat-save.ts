import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { legacyPatCiphertextGeneration } from '@canopy/core-runtime/node/vault';
import { CoreIntegrationCredentialSetParamsSchema } from '@canopy/protocol/canopy-core';
import { getElectronDaemonFilesContext } from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  DAEMON_INTEGRATION_CREDENTIAL_PLATFORMS,
  getIntegrationCredentialSession,
} from './daemon-integration-credential-seam-route';
import {
  getDataDir,
  getGitHubPatFilePath,
  getLegacyGitHubPatFilePath,
  isSameDataRoot,
} from './paths';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  SecureStorageOperationError,
} from './secure-storage-policy';
import { writeFileAtomically } from './atomic-file';

// Keep the native file change and the matching daemon acknowledgement in
// order. In particular a delayed clear must not overtake the next set.
let pendingSave = Promise.resolve();

export function saveGitHubPat(token: string): Promise<void> {
  const save = pendingSave.then(() => saveOnDaemon(token));
  pendingSave = save.catch(() => undefined);
  return save;
}

async function saveOnDaemon(token: string): Promise<void> {
  try {
    const credentialKind = 'github.pat';
    if (typeof token !== 'string') throw new Error('Invalid credential.');
    if (token) {
      // Check the wire limit before replacing the native copy.
      CoreIntegrationCredentialSetParamsSchema.parse({
        credentialKind,
        secret: token,
      });
    }
    if (
      !DAEMON_INTEGRATION_CREDENTIAL_PLATFORMS[hostPlatformOperatingSystem()] ||
      getElectronDaemonHealth().isLatched()
    ) {
      throw new Error('Credential service unavailable.');
    }
    const context = await getElectronDaemonFilesContext();
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
      throw new Error('Credential storage root mismatch.');
    }
    const { client } = await getIntegrationCredentialSession();
    const operation = token
      ? 'core.integration.credential.set'
      : 'core.integration.credential.clear';
    if (
      !client.manifest.has('operations', operation) ||
      client.signal.aborted
    ) {
      throw new Error('Credential service unavailable.');
    }

    // The daemon fences its copy to the exact safeStorage ciphertext on disk.
    // Main retains the native encryption key and legacy path compatibility.
    const filePath = getGitHubPatFilePath();
    const legacyPath = getLegacyGitHubPatFilePath();
    let result;
    if (token) {
      const storage = getSecretStoragePolicy();
      const encrypted = storage.encrypt(token);
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      storage.assertCanWrite();
      await writeFileAtomically(filePath, encrypted, { mode: 0o600 });
      await rm(legacyPath, { force: true }).catch(() => undefined);
      result = await client.instruction(
        'core.integration.credential.set',
        {
          credentialKind,
          secret: token,
          expectedLegacyGeneration: legacyPatCiphertextGeneration(encrypted),
        },
        {
          signal: AbortSignal.timeout(10_000),
          metadata: { idempotencyKey: randomUUID() },
        },
      );
    } else {
      await rm(legacyPath, { force: true });
      await rm(filePath, { force: true });
      result = await client.instruction(
        'core.integration.credential.clear',
        { credentialKind },
        { signal: AbortSignal.timeout(10_000) },
      );
    }
    if (
      result.credentialKind !== credentialKind ||
      result.configured !== Boolean(token)
    ) {
      throw new Error('Unexpected credential response.');
    }
  } catch (error) {
    // Drop transport, validation and native error text before IPC or reporting.
    const failure = getSecureStorageFailure(error);
    if (failure) throw new SecureStorageOperationError(failure);
    throw new Error('GitHub credential save failed.');
  }
}
