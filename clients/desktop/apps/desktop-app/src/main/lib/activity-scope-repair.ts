import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
} from '@canopy/desktop-shared/types';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { writeFileAtomically } from './atomic-file';

export type ActivityRepairTarget =
  | { kind: 'converted'; projectId: string }
  | {
      kind: 'organization';
      organizationId: string;
      projectId: string;
      key: string;
    }
  | { kind: 'personal'; key: 'personal' };

export function activityRepairTarget(ownership: {
  owner?: WorkspaceOwnerBinding;
  ownershipTransfer?: WorkspaceOwnershipTransfer;
}): ActivityRepairTarget | null {
  const { owner, ownershipTransfer } = ownership;
  if (owner !== undefined) {
    if (
      ownershipTransfer !== undefined &&
      ownershipTransfer.movedBackAt === undefined &&
      ownershipTransfer.projectId === owner.projectId
    ) {
      return { kind: 'converted', projectId: owner.projectId };
    }
    return {
      kind: 'organization',
      organizationId: owner.organizationId,
      projectId: owner.projectId,
      key: `organization:${owner.organizationId}:${owner.projectId}`,
    };
  }
  if (ownershipTransfer !== undefined) return null;
  return { kind: 'personal', key: 'personal' };
}

const TERMINAL_REFUSALS = new Set([
  'forbidden',
  'invalid_request',
  'not_personal',
  'source_project_conflict',
  'repository_mismatch',
  'scope_prohibited',
  'body_unreadable',
]);

export function classifyActivityRepairFailure(
  error: unknown,
): 'retry' | `refused-${string}` {
  if (!(error instanceof CanopyCloudClientError)) return 'retry';
  if (error.status === 400) return 'refused-invalid_request';
  const code = error.serverCode ?? '';
  return TERMINAL_REFUSALS.has(code) ? `refused-${code}` : 'retry';
}

export interface ActivityRepairRecord {
  target: string;
  outcome: string;
  at: string;
}

export interface ActivityRepairLedgerFile {
  version: 1;
  byAccount: Record<string, Record<string, ActivityRepairRecord>>;
}

const ACCOUNT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const WORKSPACE_ID = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_FIELD_LENGTH = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isField(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_FIELD_LENGTH;
}

function normalizeRecord(value: unknown): ActivityRepairRecord | null {
  if (
    !isRecord(value) ||
    !isField(value.target) ||
    !isField(value.outcome) ||
    !isField(value.at)
  )
    return null;
  return { target: value.target, outcome: value.outcome, at: value.at };
}

export function normalizeActivityRepairLedger(
  value: unknown,
): ActivityRepairLedgerFile {
  const byAccount: ActivityRepairLedgerFile['byAccount'] = {};
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.byAccount)) {
    return { version: 1, byAccount };
  }
  for (const [accountId, entries] of Object.entries(value.byAccount)) {
    if (
      !ACCOUNT_ID.test(accountId) ||
      RESERVED_KEYS.has(accountId) ||
      !isRecord(entries)
    )
      continue;
    const records: Record<string, ActivityRepairRecord> = {};
    for (const [workspaceId, entry] of Object.entries(entries)) {
      const record = normalizeRecord(entry);
      if (WORKSPACE_ID.test(workspaceId) && record !== null) {
        records[workspaceId] = record;
      }
    }
    if (Object.keys(records).length > 0) byAccount[accountId] = records;
  }
  return { version: 1, byAccount };
}

export interface ActivityRepairLedger {
  read(accountId: string): Promise<Record<string, ActivityRepairRecord>>;
  record(
    accountId: string,
    workspaceId: string,
    record: ActivityRepairRecord,
  ): Promise<void>;
}

export function createActivityRepairLedger(
  filePath: () => string,
): ActivityRepairLedger {
  let pending: Promise<void> = Promise.resolve();
  async function load(): Promise<ActivityRepairLedgerFile> {
    try {
      return normalizeActivityRepairLedger(
        JSON.parse(await readFile(filePath(), 'utf8')),
      );
    } catch {
      return { version: 1, byAccount: {} };
    }
  }
  return {
    async read(accountId): Promise<Record<string, ActivityRepairRecord>> {
      await pending;
      return (await load()).byAccount[accountId] ?? {};
    },
    record(accountId, workspaceId, record): Promise<void> {
      const operation = pending.then(async (): Promise<void> => {
        const file = await load();
        const next = normalizeActivityRepairLedger({
          version: 1,
          byAccount: {
            ...file.byAccount,
            [accountId]: {
              ...file.byAccount[accountId],
              [workspaceId]: record,
            },
          },
        });
        const path = filePath();
        await mkdir(dirname(path), { recursive: true });
        await writeFileAtomically(path, JSON.stringify(next), { mode: 0o600 });
      });
      pending = operation.catch((): void => {});
      return operation;
    },
  };
}
