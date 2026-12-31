import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  PersonalProjectOperationSchema,
  type PersonalProjectOperation,
} from '@canopy/protocol/organizations';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../storage';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';

/*
 * CAN-9912 L6: portable Node journal for `<dataRoot>/personal-organization-upgrade.json`
 * (`personal_organization_upgrade`).
 *
 * Parity with `apps/desktop-app/src/main/lib/personal-organization-upgrade-journal.ts`:
 * strips non-refusal `project.reason` strings, serializes per-path edits,
 * prunes completed records older than 30 days while keeping active/refused and
 * terminal records, writes atomically with mode 0o600, and gates every write
 * on `evaluateStorageWrite('personal_organization_upgrade', 'daemon', ownership)`.
 */

export const PERSONAL_UPGRADE_JOURNAL_FILENAME =
  'personal-organization-upgrade.json';
const PRUNE_WINDOW_MS = 30 * 24 * 60 * 60_000;

export class PersonalUpgradeJournalUnreadableError extends Error {
  constructor(message = 'Upgrade journal is unreadable') {
    super(message);
    this.name = 'PersonalUpgradeJournalUnreadableError';
  }
}

export class PersonalUpgradeStorageNotOwnedError extends Error {
  constructor(
    message = 'personal_organization_upgrade is not owned by core-daemon',
  ) {
    super(message);
    this.name = 'PersonalUpgradeStorageNotOwnedError';
  }
}

function sanitizeOperation(
  operation: PersonalProjectOperation,
): PersonalProjectOperation {
  return {
    ...operation,
    projects: operation.projects.map((project) => {
      if (
        project.reason === undefined ||
        (project.outcome === 'repositories-not-in-team' && !project.reasonCode)
      ) {
        return project;
      }
      // Only repository refusal names are needed for replay. Earlier builds
      // also stored arbitrary error messages, including repository excerpts.
      const safe = { ...project };
      delete safe.reason;
      return safe;
    }),
  };
}

function parseJournalDocument(value: unknown): PersonalProjectOperation[] {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Reflect.get(value, 'version') !== 1
  ) {
    throw new PersonalUpgradeJournalUnreadableError();
  }
  const rawOps: unknown = Reflect.get(value, 'operations');
  if (!Array.isArray(rawOps)) {
    throw new PersonalUpgradeJournalUnreadableError();
  }
  const operations: PersonalProjectOperation[] = [];
  for (const item of rawOps) {
    const parsed = PersonalProjectOperationSchema.safeParse(item);
    if (!parsed.success) throw new PersonalUpgradeJournalUnreadableError();
    operations.push(sanitizeOperation(parsed.data));
  }
  return operations;
}

export interface PersonalUpgradeJournal {
  read(): Promise<PersonalProjectOperation[]>;
  update(operation: PersonalProjectOperation): Promise<void>;
  remove(
    key: Pick<PersonalProjectOperation, 'accountId' | 'operationId'>,
  ): Promise<void>;
}

export interface CreatePersonalUpgradeJournalOptions {
  readonly path: () => string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly nowMs?: () => number;
  readonly renameOptions?: RenameReplacingOptions;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function writeJsonAtomically(
  filePath: string,
  payload: string,
  renameOptions: RenameReplacingOptions,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.personal-organization-upgrade.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await renameReplacing(tempPath, filePath, renameOptions);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

const writesByPath = new Map<string, Promise<void>>();

export function createPersonalUpgradeJournal(
  options: CreatePersonalUpgradeJournalOptions,
): PersonalUpgradeJournal {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const nowMs = options.nowMs ?? Date.now;
  const renameOptions: RenameReplacingOptions = options.renameOptions ?? {
    platform: null,
  };

  function assertDaemonWriteAllowed(): void {
    const decision = evaluateStorageWrite(
      'personal_organization_upgrade',
      'daemon',
      ownership,
    );
    if (!decision.allowed) {
      throw new PersonalUpgradeStorageNotOwnedError();
    }
  }

  async function readRaw(): Promise<PersonalProjectOperation[]> {
    try {
      const parsed: unknown = JSON.parse(
        await readFile(options.path(), 'utf8'),
      );
      return parseJournalDocument(parsed);
    } catch (error) {
      if (isEnoent(error)) return [];
      if (error instanceof SyntaxError) {
        throw new PersonalUpgradeJournalUnreadableError();
      }
      throw error;
    }
  }

  function edit(
    key: Pick<PersonalProjectOperation, 'accountId' | 'operationId'>,
    replacement?: PersonalProjectOperation,
  ): Promise<void> {
    try {
      assertDaemonWriteAllowed();
    } catch (error) {
      return Promise.reject(
        error instanceof Error
          ? error
          : new PersonalUpgradeStorageNotOwnedError(),
      );
    }
    const filePath = options.path();
    const write = (writesByPath.get(filePath) ?? Promise.resolve()).then(
      async () => {
        assertDaemonWriteAllowed();
        const current = await readRaw();
        const retained = current.filter(
          (entry) =>
            !(
              entry.accountId === key.accountId &&
              entry.operationId === key.operationId
            ),
        );
        // Keep every active/refused recovery record; prune only old completed work.
        const cutoff = nowMs() - PRUNE_WINDOW_MS;
        const operations = replacement
          ? retained.filter(
              (entry) =>
                entry.terminalReason !== undefined ||
                entry.projects.some(
                  (project) =>
                    project.outcome === 'pending' ||
                    project.outcome === 'converted-private',
                ) ||
                Date.parse(entry.updatedAt) >= cutoff,
            )
          : retained;
        if (replacement) {
          operations.push(
            sanitizeOperation(
              PersonalProjectOperationSchema.parse(replacement),
            ),
          );
        }
        await writeJsonAtomically(
          filePath,
          JSON.stringify({ version: 1, operations }),
          renameOptions,
        );
      },
    );
    const settled = write.catch(() => undefined);
    writesByPath.set(filePath, settled);
    void settled.then(() => {
      if (writesByPath.get(filePath) === settled) writesByPath.delete(filePath);
    });
    return write;
  }

  return {
    async read(): Promise<PersonalProjectOperation[]> {
      await writesByPath.get(options.path());
      return readRaw();
    },
    update: (operation) => edit(operation, operation),
    remove: (key) => edit(key),
  };
}
