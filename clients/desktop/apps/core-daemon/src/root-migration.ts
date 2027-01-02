import { homedir } from 'node:os';
import {
  canonicalStoragePath,
  readInternalRootStartup,
  type InternalRootStartupReader,
} from '@canopy/core-platform/build-storage-startup';
import { hasDataDirectoryOverride } from '@canopy/core-runtime/node/build-identity';
import type { RootMigration } from '@canopy/core-runtime/node/chat/root-migration-notice';

export function createDaemonRootMigration(options: {
  readonly identity: Parameters<InternalRootStartupReader>[0]['identity'];
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly read?: InternalRootStartupReader;
}): () => RootMigration | undefined {
  const { identity, dataRoot, environment } = options;
  const read = options.read ?? readInternalRootStartup;
  let known: { readonly migration: RootMigration | undefined } | undefined;
  const readOnce = (): RootMigration | undefined => {
    if (identity.build !== 'internal' || hasDataDirectoryOverride(environment))
      return undefined;
    let completed: RootMigration | undefined;
    const state = read({
      home: canonicalStoragePath(homedir()),
      identity,
      onCompletedMigration: (migration) => {
        completed = migration;
      },
    });
    return state === 'complete' && completed?.destination === dataRoot
      ? completed
      : undefined;
  };
  return () => (known ??= { migration: readOnce() }).migration;
}
