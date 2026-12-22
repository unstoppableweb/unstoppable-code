/**
 * Device-local, account-partitioned origin ledger (CAN-2962).
 * Editing, managed import, cache failure, sign-out, or revocation must never
 * erase organization origin. There is no general delete/clear API and
 * org-to-Personal conversion is rejected. Receipts are not access grants and
 * must stay out of telemetry, catalog sync, and default diagnostics.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isInstallReceipt,
  type InstallReceipt,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  assertNoUnreadableProvenance,
  findLocalInstallReceipt,
  normalizeReceipt,
  readReceipts,
  type ReceiptFile,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { writeStoreFileDurably } from './durable-store-write';
import { getDataDir } from './paths';

function hasHostAttribution(receipt: InstallReceipt): boolean {
  return (
    receipt.sourceKind !== undefined ||
    receipt.sharedByName !== undefined ||
    receipt.ownerName !== undefined ||
    receipt.teamName !== undefined
  );
}

function hostAttributionOf(
  receipt: InstallReceipt,
): Pick<
  InstallReceipt,
  'sourceKind' | 'sharedByName' | 'ownerName' | 'teamName'
> {
  return {
    ...(receipt.sourceKind !== undefined
      ? { sourceKind: receipt.sourceKind }
      : {}),
    ...(receipt.sharedByName !== undefined
      ? { sharedByName: receipt.sharedByName }
      : {}),
    ...(receipt.ownerName !== undefined
      ? { ownerName: receipt.ownerName }
      : {}),
    ...(receipt.teamName !== undefined ? { teamName: receipt.teamName } : {}),
  };
}

function sortedStringRecord<T extends string>(
  record: Record<string, T> | undefined,
): Record<string, T> | undefined {
  if (record === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function rollbackComparisonSnapshot(
  receipt: InstallReceipt,
  wireSafeOnly: boolean,
): string {
  const normalized = normalizeReceipt({ ...receipt, localResourceIds: [] });
  return JSON.stringify({
    family: normalized.family,
    remoteId: normalized.remoteId,
    shareScope: normalized.shareScope,
    ownerContext: normalized.ownerContext,
    hash: normalized.hash,
    authorizedAt: normalized.authorizedAt,
    ...(normalized.uninstalledLocalResourceIds !== undefined
      ? {
          uninstalledLocalResourceIds: [
            ...normalized.uninstalledLocalResourceIds,
          ].sort(),
        }
      : {}),
    ...(normalized.localContentHashes !== undefined
      ? {
          localContentHashes: sortedStringRecord(normalized.localContentHashes),
        }
      : {}),
    ...(normalized.localResourceRoles !== undefined
      ? {
          localResourceRoles: sortedStringRecord(normalized.localResourceRoles),
        }
      : {}),
    ...(wireSafeOnly ? {} : hostAttributionOf(normalized)),
  });
}

function mergedUninstalledIds(
  previous: InstallReceipt[],
  receipt: InstallReceipt,
): string[] | undefined {
  const touched = new Set(receipt.localResourceIds ?? []);
  const removed = new Set(
    previous
      .flatMap((row) => row.uninstalledLocalResourceIds ?? [])
      .filter((id) => !touched.has(id)),
  );
  for (const id of receipt.uninstalledLocalResourceIds ?? []) removed.add(id);
  return removed.size ||
    receipt.uninstalledLocalResourceIds !== undefined ||
    previous.some((row) => row.uninstalledLocalResourceIds !== undefined)
    ? Array.from(removed)
    : undefined;
}

// One writer per file across account-bound handles; account switches cannot
// redirect a queued write, and a rejected write does not poison later writes.
const writes = new Map<string, Promise<void>>();
// The file whose queued write is running its caller's terminal validator.
// That validator may read receipts (a collection update rereads its own
// collection), so those reads see the committed file instead of waiting for
// the write that waits on them. A write from inside it fails for the same reason.
const validating = new AsyncLocalStorage<string>();

function pendingWrite(file: string): Promise<void> | undefined {
  return validating.getStore() === file ? undefined : writes.get(file);
}

function nestedWriteError(file: string): Error | undefined {
  return validating.getStore() === file
    ? new Error('A resource install receipt validator cannot write receipts')
    : undefined;
}

export function createResourceInstallReceiptsStore(
  accountId: string,
  dataDir = getDataDir(),
): {
  record(
    receipt: InstallReceipt,
    validateCurrent?: () => Promise<void>,
    publication?:
      | { revision: string; localId: string }
      | { revision: string; skills: true },
  ): Promise<void>;
  rollbackInstall(
    receipt: InstallReceipt,
    previous: InstallReceipt | undefined,
  ): Promise<void>;
  find(
    family: string,
    remoteId: string,
    strict?: boolean,
  ): Promise<InstallReceipt | undefined>;
  listForAccount(strict?: boolean): Promise<InstallReceipt[]>;
  listOrganizationContentOwners(
    family: string,
    hash: string,
  ): Promise<string[]>;
  findLocal(
    family: string,
    localId: string,
  ): Promise<{ accountId: string; receipt: InstallReceipt } | undefined>;
} {
  if (!accountId.trim())
    throw new Error('An account is required for install receipts');
  const file = join(dataDir, 'resource-install-receipts.json');
  async function listForAccount(strict = false): Promise<InstallReceipt[]> {
    await pendingWrite(file);
    const state = await readReceipts(file, strict);
    if (
      strict &&
      Object.prototype.hasOwnProperty.call(state.byAccount, accountId) &&
      state.byAccount[accountId].some((row) => !isInstallReceipt(row))
    )
      throw new Error('Invalid resource install receipt');
    return Object.prototype.hasOwnProperty.call(state.byAccount, accountId)
      ? state.byAccount[accountId]
          .filter(isInstallReceipt)
          .map(normalizeReceipt)
      : [];
  }
  return {
    record(receipt, validateCurrent, publication): Promise<void> {
      if (!isInstallReceipt(receipt))
        return Promise.reject(new Error('Invalid resource install receipt'));
      const nested = nestedWriteError(file);
      if (nested) return Promise.reject(nested);
      let normalized = normalizeReceipt(receipt);
      const run = (writes.get(file) ?? Promise.resolve()).then(
        async (): Promise<void> => {
          const state = await readReceipts(file, true, false);
          const pending = state.pendingCollection;
          const skills = state.pendingSkills;
          if (
            skills &&
            receipt.family === 'skills' &&
            (skills.receipt.remoteId === receipt.remoteId ||
              receipt.localResourceIds?.some((id) =>
                skills.receipt.localResourceIds?.includes(id),
              ))
          )
            throw new Error('Skill receipts are awaiting publication');
          if (
            pending &&
            receipt.family === 'collections' &&
            (receipt.remoteId === pending.receipt.remoteId ||
              receipt.localResourceIds?.includes(pending.localId))
          )
            throw new Error('Collection receipt is awaiting publication');
          if (publication && (pending || skills))
            throw new Error('Publication in progress');
          if (publication && 'skills' in publication) {
            const ids = receipt.localResourceIds;
            if (receipt.family !== 'skills' || !ids?.length)
              throw new Error('Invalid skill receipt reservation');
            assertNoUnreadableProvenance(
              state,
              'skills',
              (row) =>
                row.remoteId === receipt.remoteId ||
                (Array.isArray(row.localResourceIds) &&
                  row.localResourceIds.some(
                    (id: unknown) => typeof id === 'string' && ids.includes(id),
                  )),
            );
          }
          if (publication && 'localId' in publication) {
            assertNoUnreadableProvenance(
              state,
              'collections',
              (row) =>
                Array.isArray(row.localResourceIds) &&
                row.localResourceIds.includes(publication.localId),
            );
          }
          if (
            publication &&
            'localId' in publication &&
            (pending ||
              receipt.family !== 'collections' ||
              receipt.localResourceIds?.length !== 1 ||
              receipt.localResourceIds[0] !== publication.localId)
          )
            throw new Error('Invalid Collection receipt reservation');
          const rows = Object.prototype.hasOwnProperty.call(
            state.byAccount,
            accountId,
          )
            ? state.byAccount[accountId]
            : [];
          const previous = rows
            .filter(isInstallReceipt)
            .filter(
              (row) =>
                row.family === normalized.family &&
                row.remoteId === normalized.remoteId,
            );
          if (
            previous.some(
              (row) =>
                (publication && row.sourceKind !== normalized.sourceKind) ||
                (row.ownerContext.kind === 'organization' &&
                  !isSameWorkspaceContext(
                    row.ownerContext,
                    normalized.ownerContext,
                  )),
            )
          ) {
            throw new Error('Resource install origin cannot be replaced');
          }
          if (
            normalized.uninstalledLocalResourceIds?.length &&
            previous.length
          ) {
            // A removal records only lifecycle state. It cannot advance or
            // rewind source metadata captured before this queued mutation.
            const latest = previous[previous.length - 1];
            normalized = {
              ...normalizeReceipt(latest),
              localResourceIds: normalized.localResourceIds,
              uninstalledLocalResourceIds:
                normalized.uninstalledLocalResourceIds,
            };
          }
          const aliases = Array.from(
            new Set([
              ...previous.flatMap((row) => row.localResourceIds ?? []),
              ...(normalized.localResourceIds ?? []),
            ]),
          );
          const removed = mergedUninstalledIds(previous, normalized);
          if (removed !== undefined)
            normalized.uninstalledLocalResourceIds = removed;
          if (aliases.length) normalized.localResourceIds = aliases;
          const previousHashes: Record<string, string> = {};
          const previousRoles: NonNullable<
            InstallReceipt['localResourceRoles']
          > = {};
          for (const row of previous) {
            Object.assign(previousRoles, row.localResourceRoles);
            for (const [id, hash] of Object.entries(
              row.localContentHashes ?? {},
            ))
              previousHashes[id] = hash;
          }
          // Older writers cannot justify a new baseline for existing copies.
          if (
            normalized.localContentHashes ||
            Object.keys(previousHashes).length
          )
            normalized.localContentHashes = {
              ...previousHashes,
              ...normalized.localContentHashes,
            };
          if (
            normalized.localResourceRoles ||
            Object.keys(previousRoles).length
          )
            normalized.localResourceRoles = {
              ...previousRoles,
              ...normalized.localResourceRoles,
            };
          for (const [ownerAccount, receipts] of Object.entries(
            state.byAccount,
          )) {
            if (
              receipts
                .filter(isInstallReceipt)
                .some(
                  (row) =>
                    row.family === normalized.family &&
                    (ownerAccount !== accountId ||
                      row.remoteId !== normalized.remoteId) &&
                    row.localResourceIds?.some((id) => aliases.includes(id)),
                )
            )
              throw new Error('Resource install origin cannot be replaced');
          }
          if (publication && 'skills' in publication) {
            for (const id of receipt.localResourceIds ?? []) {
              if (
                previous.some((row) =>
                  row.uninstalledLocalResourceIds?.includes(id),
                )
              )
                throw new Error('Skill removed during package install');
              if (
                previousRoles[id] === 'primary' &&
                normalized.localResourceRoles
              )
                normalized.localResourceRoles[id] = 'primary';
            }
          }
          const next = rows.filter(
            (row) =>
              !isInstallReceipt(row) ||
              row.family !== normalized.family ||
              row.remoteId !== normalized.remoteId,
          );
          const accounts: [string, unknown[]][] = Object.entries(
            state.byAccount,
          );
          accounts.push([accountId, [...next, normalized]]);
          const updated: ReceiptFile =
            publication && 'skills' in publication
              ? {
                  version: 1,
                  byAccount: state.byAccount,
                  pendingSkills: {
                    revision: publication.revision,
                    accountId,
                    receipt: normalized,
                    publishing: false,
                  },
                }
              : publication
                ? {
                    version: 1,
                    byAccount: state.byAccount,
                    pendingCollection: {
                      ...publication,
                      accountId,
                      receipt: normalized,
                    },
                  }
                : {
                    version: 1,
                    byAccount: Object.fromEntries(accounts),
                    pendingCollection: pending,
                    pendingSkills: skills,
                  };
          if (validateCurrent) await validating.run(file, validateCurrent);
          await mkdir(dataDir, { recursive: true });
          await writeStoreFileDurably(
            file,
            `${JSON.stringify(updated, null, 2)}\n`,
            { mode: 0o600 },
          );
        },
      );
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      writes.set(file, settled);
      void settled.then(() => {
        if (writes.get(file) === settled) writes.delete(file);
      });
      return run;
    },
    rollbackInstall(receipt, previous): Promise<void> {
      // Only an aborted install may undo its newly created aliases. Preserve
      // older origins and any aliases added by another operation meanwhile.
      const nested = nestedWriteError(file);
      if (nested) return Promise.reject(nested);
      const run = (writes.get(file) ?? Promise.resolve()).then(
        async (): Promise<void> => {
          // Strict like every other mutation: a malformed account entry must
          // fail the rollback instead of being rewritten as an empty array.
          const state = await readReceipts(file, true, false);
          const pending = state.pendingCollection;
          const skills = state.pendingSkills;
          if (
            skills &&
            receipt.family === 'skills' &&
            (skills.receipt.remoteId === receipt.remoteId ||
              receipt.localResourceIds?.some((id) =>
                skills.receipt.localResourceIds?.includes(id),
              ))
          )
            throw new Error('Skill receipts are awaiting publication');
          if (
            pending &&
            receipt.family === 'collections' &&
            (receipt.remoteId === pending.receipt.remoteId ||
              receipt.localResourceIds?.includes(pending.localId))
          )
            throw new Error('Collection receipt is awaiting publication');
          const rows = Object.prototype.hasOwnProperty.call(
            state.byAccount,
            accountId,
          )
            ? state.byAccount[accountId]
            : [];
          const next = rows.map((row): unknown => {
            // Malformed rows are provenance too: carry them through untouched.
            if (!isInstallReceipt(row)) return row;
            if (
              row.family !== receipt.family ||
              row.remoteId !== receipt.remoteId
            )
              return row;
            // An alias an uninstall marked removed since stays with its
            // marker: a marker without its alias makes the row invalid.
            const added = (receipt.localResourceIds ?? []).filter(
              (id) =>
                !previous?.localResourceIds?.includes(id) &&
                !row.uninstalledLocalResourceIds?.includes(id),
            );
            const aliases = (row.localResourceIds ?? []).filter(
              (id) => !added.includes(id),
            );
            // A failed skill or workflow replacement must not advance its
            // installed hash or attribution: the organization content check
            // reads a workflow's hash (CAN-5678). Compare the whole attempted
            // snapshot so rollback cannot erase a later update; aliases are
            // reconciled separately. Wire-projected skill origin-copy plans
            // strip host-only attribution before crossing the wire, so when
            // neither `receipt` nor `previous` carries host-only attribution,
            // compare the wire-safe fields and preserve `row`'s attribution.
            if (
              (row.family === 'skills' || row.family === 'pipelines') &&
              previous
            ) {
              const wireSafeSkillRollback =
                row.family === 'skills' &&
                !hasHostAttribution(receipt) &&
                !hasHostAttribution(previous);
              const attempted: InstallReceipt = {
                ...receipt,
                localResourceIds: [],
                uninstalledLocalResourceIds: mergedUninstalledIds(
                  [previous],
                  receipt,
                ),
                localContentHashes:
                  receipt.localContentHashes || previous.localContentHashes
                    ? {
                        ...previous.localContentHashes,
                        ...receipt.localContentHashes,
                      }
                    : undefined,
                localResourceRoles:
                  receipt.localResourceRoles || previous.localResourceRoles
                    ? {
                        ...previous.localResourceRoles,
                        ...receipt.localResourceRoles,
                      }
                    : undefined,
              };
              if (
                rollbackComparisonSnapshot(row, wireSafeSkillRollback) ===
                rollbackComparisonSnapshot(attempted, wireSafeSkillRollback)
              ) {
                return {
                  ...normalizeReceipt(
                    wireSafeSkillRollback
                      ? { ...previous, ...hostAttributionOf(row) }
                      : previous,
                  ),
                  localResourceIds: aliases,
                };
              }
            }
            // A later update keeps the row, but an alias the attempt revived
            // from removed is removed again: its copy didn't stay.
            const revived = (
              previous?.uninstalledLocalResourceIds ?? []
            ).filter(
              (id) =>
                aliases.includes(id) &&
                (receipt.localResourceIds ?? []).includes(id) &&
                !receipt.uninstalledLocalResourceIds?.includes(id),
            );
            const removed = [
              ...new Set([
                ...(row.uninstalledLocalResourceIds ?? []),
                ...revived,
              ]),
            ];
            return {
              ...row,
              ...(revived.length > 0
                ? { uninstalledLocalResourceIds: removed }
                : {}),
              localResourceIds: aliases,
              ...(row.localContentHashes
                ? {
                    localContentHashes: Object.fromEntries(
                      Object.entries(row.localContentHashes).filter(([id]) =>
                        aliases.includes(id),
                      ),
                    ),
                  }
                : {}),
              ...(row.localResourceRoles
                ? {
                    localResourceRoles: Object.fromEntries(
                      Object.entries(row.localResourceRoles).filter(([id]) =>
                        aliases.includes(id),
                      ),
                    ),
                  }
                : {}),
            };
          });
          const updated: ReceiptFile = {
            version: 1,
            byAccount: { ...state.byAccount, [accountId]: next },
            pendingCollection: pending,
            pendingSkills: skills,
          };
          await mkdir(dataDir, { recursive: true });
          await writeStoreFileDurably(
            file,
            `${JSON.stringify(updated, null, 2)}\n`,
            { mode: 0o600 },
          );
        },
      );
      const settled = run.then(
        () => undefined,
        () => undefined,
      );
      writes.set(file, settled);
      void settled.then(() => {
        if (writes.get(file) === settled) writes.delete(file);
      });
      return run;
    },
    async find(
      family,
      remoteId,
      strict = false,
    ): Promise<InstallReceipt | undefined> {
      return (await listForAccount(strict)).find(
        (row) => row.family === family && row.remoteId === remoteId,
      );
    },
    async findLocal(
      family,
      localId,
    ): Promise<{ accountId: string; receipt: InstallReceipt } | undefined> {
      await pendingWrite(file);
      return findLocalInstallReceipt(file, family, localId);
    },
    async listOrganizationContentOwners(family, hash): Promise<string[]> {
      await pendingWrite(file);
      const state = await readReceipts(file);
      assertNoUnreadableProvenance(state, family, (row) => row.hash === hash);
      return Array.from(
        new Set(
          Object.values(state.byAccount).flatMap((rows) =>
            rows
              .filter(isInstallReceipt)
              .flatMap((row) =>
                row.family === family &&
                row.hash === hash &&
                row.ownerContext.kind === 'organization'
                  ? [row.ownerContext.organizationId]
                  : [],
              ),
          ),
        ),
      );
    },
    listForAccount,
  };
}

export async function hasPendingSkillReceipts(): Promise<boolean> {
  const file = join(getDataDir(), 'resource-install-receipts.json');
  await pendingWrite(file);
  return Boolean((await readReceipts(file, true, false)).pendingSkills);
}

// The daemon opens a replacement responder only after its old reservation
// drains. At that boundary recover either outcome, including a lost reply.
export function settleCollectionReceipt(
  revision?: string,
  dataDir = getDataDir(),
  action: 'settle' | 'publish' | 'rollback' = 'settle',
  validate?: (accountId: string) => Promise<void>,
): Promise<void> {
  const file = join(dataDir, 'resource-install-receipts.json');
  const run = (writes.get(file) ?? Promise.resolve()).then(
    async (): Promise<void> => {
      const state = await readReceipts(file, true, action === 'settle');
      const pending = state.pendingSkills ?? state.pendingCollection;
      if (!pending || (revision && pending.revision !== revision)) {
        if (action !== 'settle') throw new Error('Unknown receipt reservation');
        return;
      }
      if (action !== 'settle' && (!revision || !state.pendingSkills))
        throw new Error('Invalid skill receipt transition');
      const updated: ReceiptFile = { version: 1, byAccount: state.byAccount };
      if (action === 'publish' && state.pendingSkills) {
        if (!validate || state.pendingSkills.publishing)
          throw new Error('Invalid skill publish');
        await validating.run(file, () => validate(pending.accountId));
        updated.pendingSkills = { ...state.pendingSkills, publishing: true };
      }
      await writeStoreFileDurably(
        file,
        JSON.stringify(updated, null, 2) + '\n',
        { mode: 0o600 },
      );
    },
  );
  const settled = run.catch(() => undefined);
  writes.set(file, settled);
  void settled.then(() => {
    if (writes.get(file) === settled) writes.delete(file);
  });
  return run;
}
