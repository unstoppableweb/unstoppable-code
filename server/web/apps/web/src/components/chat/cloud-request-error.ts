import { readRetryAfterSeconds } from '@canopy/protocol/settings/cloud-retry-after';
import { isCloudRepositoryFailureCode } from '@/lib/cloud/cloud-repository-contracts';
import {
  cloudRepositoryFailureCopy,
  readCloudRepositoryErrorBody,
} from '@/lib/cloud/cloud-repository-errors';
import { clientCloudErrorCode } from '@/lib/cloud-client/transport/send-error';
import { noteProviderKeyRefusal } from '@/lib/cloud/provider-key-errors';

export class CloudRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly details: unknown,
    message: string,
    readonly retryAfterSeconds: number | null = null,
    readonly retryable: boolean = false,
    readonly ownKeyLimit: { readonly resetsAt: string | null } | null = null,
  ) {
    super(message);
    this.name = 'CloudRequestError';
  }
}

export function ownKeyLimitOf(
  code: unknown,
  resetsAt: unknown,
): { readonly resetsAt: string | null } | null {
  if (code !== 'OWN_KEY_COMPUTE_LIMIT') return null;
  return { resetsAt: typeof resetsAt === 'string' ? resetsAt : null };
}

export const GENERIC_FAILURE_MESSAGE = 'Something went wrong. Try again.';

export { readRetryAfterSeconds };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface CloudErrorBody {
  readonly code: string | null;
  readonly message: string | null;
  readonly details?: unknown;
  readonly retryable: boolean;
  readonly ownKeyLimit?: { readonly resetsAt: string | null } | null;
}

const UNREADABLE: CloudErrorBody = {
  code: null,
  message: null,
  retryable: false,
};

function readErrorBody(body: unknown, status: number): CloudErrorBody {
  const typed = readCloudRepositoryErrorBody(body, status);
  if (typed !== null) {
    return {
      code: typed.code,
      message: cloudRepositoryFailureCopy(typed.code),
      details: typed.details,
      retryable: typed.retryable,
    };
  }
  if (!isRecord(body) || !isRecord(body.error)) return UNREADABLE;
  const { code } = body.error;
  if (isCloudRepositoryFailureCode(code)) return UNREADABLE;
  noteProviderKeyRefusal(code, body.error.message);
  return {
    code: typeof code === 'string' ? clientCloudErrorCode(code) : null,
    message: typeof body.error.message === 'string' ? body.error.message : null,
    details: body.error.details,
    retryable: false,
    ownKeyLimit: ownKeyLimitOf(code, body.error.resetsAt),
  };
}

export async function cloudRequestErrorFromResponse(
  response: Response,
): Promise<CloudRequestError> {
  let error = UNREADABLE;
  try {
    error = readErrorBody(await response.json(), response.status);
  } catch {}
  return new CloudRequestError(
    response.status,
    error.code,
    error.details,
    error.message ?? GENERIC_FAILURE_MESSAGE,
    readRetryAfterSeconds(response.headers),
    error.retryable,
    error.ownKeyLimit ?? null,
  );
}
