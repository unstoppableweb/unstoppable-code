import type { z } from 'zod';
import { LEDGER_LIMITS } from '@canopy/protocol/canopy-core';
import {
  LEDGER_MIRROR_VERSION_HEADER,
  parseLedgerMirrorReadVersion,
  type LedgerMirrorReadVersion,
} from '@canopy/protocol/ledger-sync';
import {
  hasLedgerMirrorOperationsCapability,
  LEDGER_MIRROR_CAPABILITIES_HEADER,
} from '@canopy/protocol/ledger-sync';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { isLedgerIngestEnabled } from '@/lib/feature-flags/ledger-ingest';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';
import {
  LedgerSyncError,
  invalidLedgerRequest,
  ledgerIngestDisabled,
} from './errors';

export async function authenticateLedgerRequest(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  const auth = await getCurrentCanopyApiUser(request);
  return auth.ok
    ? auth.user
    : Response.json({ error: auth.error }, { status: auth.status });
}

export async function requireLedgerIngest(): Promise<void> {
  if (!(await isLedgerIngestEnabled())) throw ledgerIngestDisabled();
}

export function ledgerMirrorOperationsEnabled(request: Request): boolean {
  return hasLedgerMirrorOperationsCapability(
    request.headers.get(LEDGER_MIRROR_CAPABILITIES_HEADER),
  );
}

export async function readLedgerRequest<Schema extends z.ZodType>(
  request: Request,
  maxBytes: number,
  schema: Schema,
): Promise<z.output<Schema>> {
  let text: string;
  try {
    text = await readBoundedRequestText(request, maxBytes);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      throw new LedgerSyncError(
        413,
        'ledger_invalid_request',
        'The request is too large.',
        'never',
      );
    }
    throw error;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalidLedgerRequest('The request is not JSON.');
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw invalidLedgerRequest('The request does not match the contract.');
  }
  return parsed.data;
}

export function ledgerReadVersion(request: Request): LedgerMirrorReadVersion {
  return parseLedgerMirrorReadVersion(
    request.headers.get(LEDGER_MIRROR_VERSION_HEADER),
  );
}

function positiveInteger(
  searchParams: URLSearchParams,
  name: string,
  max: number,
): number | undefined {
  const value = searchParams.get(name);
  if (value === null || value === '') return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(value) || Number(value) > max) {
    throw invalidLedgerRequest(`${name} must be a positive integer.`);
  }
  return Number(value);
}

export function ledgerHistoryPage(request: Request): {
  beforeRevision?: number;
  limit?: number;
} {
  const searchParams = new URL(request.url).searchParams;
  const beforeRevision = positiveInteger(
    searchParams,
    'beforeRevision',
    Number.MAX_SAFE_INTEGER,
  );
  const limit = positiveInteger(
    searchParams,
    'limit',
    LEDGER_LIMITS.historyPageMax,
  );
  return {
    ...(beforeRevision === undefined ? {} : { beforeRevision }),
    ...(limit === undefined ? {} : { limit }),
  };
}
