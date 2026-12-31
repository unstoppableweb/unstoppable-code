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
import type {
  CopilotSealedImport,
  CopilotSealedImportResult,
} from './copilot-sealed-import';

export { COPILOT_MIGRATION_SLOT as COPILOT_SEALED_IMPORT_FAMILY } from './repository/migration-codec';

function storageUnavailable(): never {
  throw new CanopyOperationError(
    vaultError('core.vault.family.storageUnavailable'),
  );
}

export interface CopilotSealedImportModuleOptions {
  readonly open: () => Promise<CopilotSealedImport>;
  readonly observe?: (event: CopilotSealedImportEvent) => void;
}

export type CopilotSealedImportEvent =
  | 'received'
  | 'published'
  | 'unresolved'
  | 'storageUnavailable'
  | `refused:${Extract<CopilotSealedImportResult, { kind: 'refused' }>['reason']}`;

export interface CopilotSealedImportModule {
  readonly module: RuntimeModule;
  open(): Promise<CopilotSealedImport>;
  stop(): void;
}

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
  function observe(event: CopilotSealedImportEvent): void {
    try {
      options.observe?.(event);
    } catch {}
  }
  function answered(
    result: CopilotSealedImportResult,
  ): CopilotSealedImportResult {
    observe(
      result.kind === 'refused' ? `refused:${result.reason}` : result.kind,
    );
    return result;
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
          observe('received');
          if (stopped) return answered({ kind: 'refused', reason: 'busy' });
          let held: CopilotSealedImport;
          try {
            held = await importer();
          } catch {
            if (stopped) return answered({ kind: 'refused', reason: 'busy' });
            observe('storageUnavailable');
            return storageUnavailable();
          }
          const bytes = Buffer.from(envelope, 'utf8');
          try {
            return answered(
              await held.importSealed({
                generation,
                predecessorGeneration,
                envelope: bytes,
              }),
            );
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
    open: importer,
    stop(): void {
      stopped = true;
      opened?.stop();
    },
  };
}
