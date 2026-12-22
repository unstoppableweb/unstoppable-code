import { Buffer } from 'node:buffer';
import {
  CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS,
  vaultError,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CopilotSealedImport } from './copilot-sealed-import';

/** The family a sealed Copilot import's envelope binds, as the spawn epoch names it. */
export { COPILOT_MIGRATION_SLOT as COPILOT_SEALED_IMPORT_FAMILY } from './repository/migration-codec';

function storageUnavailable(): never {
  // A code only: never the envelope, the generation or a storage path.
  throw new CanopyOperationError(
    vaultError('core.vault.family.storageUnavailable'),
  );
}

export interface CopilotSealedImportModuleOptions {
  /**
   * Opens the one sealed import over the daemon vault's Copilot pilot state.
   * Called on first use, because the vault opens its store lazily; a failed
   * open is not kept, so the next request opens it again.
   */
  readonly open: () => Promise<CopilotSealedImport>;
}

export interface CopilotSealedImportModule {
  readonly module: RuntimeModule;
  /** Stops the opened import, if any; later requests are refused `busy`. */
  stop(): void;
}

/**
 * `core.vault.copilot.import` and `core.vault.copilot.import.recover`
 * (CAN-4513 P9-S1b) over {@link CopilotSealedImport}. Trusted composition
 * installs this only where the compiled `COPILOT_SEALED_IMPORT_SWITCH` entry
 * for the daemon's OS is on; the import answers every refusal itself, before
 * any write, so this module adds no admission of its own beyond the grant.
 */
export function createCopilotSealedImportModule(
  options: CopilotSealedImportModuleOptions,
): CopilotSealedImportModule {
  let opening: Promise<CopilotSealedImport> | undefined;
  let opened: CopilotSealedImport | undefined;
  let stopped = false;
  function importer(): Promise<CopilotSealedImport> {
    if (stopped) return Promise.reject(new Error('Stopped.'));
    opening ??= options.open().then(
      (value) => {
        if (stopped) {
          value.stop();
          throw new Error('Stopped.');
        }
        opened = value;
        return value;
      },
      (error: unknown) => {
        opening = undefined;
        throw error;
      },
    );
    return opening;
  }
  const module = defineRuntimeModule({
    name: 'core.vault.copilotImport',
    plane: 'core',
    services: [],
    definitions: {
      queries: {},
      instructions: CORE_VAULT_COPILOT_IMPORT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.vault.copilot.import': async ({
          generation,
          predecessorGeneration,
          envelope,
        }) => {
          if (stopped) return { kind: 'refused', reason: 'busy' } as const;
          let held: CopilotSealedImport;
          try {
            held = await importer();
          } catch {
            if (stopped) return { kind: 'refused', reason: 'busy' } as const;
            return storageUnavailable();
          }
          const bytes = Buffer.from(envelope, 'utf8');
          try {
            return await held.importSealed({
              generation,
              predecessorGeneration,
              envelope: bytes,
            });
          } finally {
            bytes.fill(0);
          }
        },
        'core.vault.copilot.import.recover': async () => {
          if (stopped) return { outcome: 'unresolved' } as const;
          let held: CopilotSealedImport;
          try {
            held = await importer();
          } catch {
            if (stopped) return { outcome: 'unresolved' } as const;
            return storageUnavailable();
          }
          return { outcome: await held.recover() };
        },
      },
    },
  });
  return {
    module,
    stop(): void {
      stopped = true;
      opened?.stop();
    },
  };
}
