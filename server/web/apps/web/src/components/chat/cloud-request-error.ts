// ---------------------------------------------------------------------------
// The error a non-2xx `/cloud/*` response becomes in the chat client's fetch
// layer (`use-cloud-workspaces.ts`).
//
// Canopy's coded envelope `{ error: { code, message, details? } }` keeps its
// code, message and details as before. A repository-project or GitHub
// connection code (REG-3021) is read through the contract reader instead: it
// is trusted only with its contract status, its message is the local fixed
// copy, its details are allowlisted, and `retryable` comes from the fixed
// table, never from the body. Anything else (an HTML page from the edge, a
// flat body) has no code and reads as generic copy. `Retry-After` survives in
// every case.
// ---------------------------------------------------------------------------

import { readRetryAfterSeconds } from '@canopy/protocol/settings/cloud-retry-after';
import { isCloudRepositoryFailureCode } from '@/lib/cloud/cloud-repository-contracts';
import {
  cloudRepositoryFailureCopy,
  readCloudRepositoryErrorBody,
} from '@/lib/cloud/cloud-repository-errors';
import { clientCloudErrorCode } from '@/lib/cloud-client/transport/send-error';
import { noteProviderKeyRefusal } from '@/lib/cloud/provider-key-errors';

/** A non-2xx `/cloud/*` response, carrying the status for 402 handling. */
export class CloudRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    /**
     * The envelope's details. For a repository or GitHub connection code
     * these are the allowlisted `CloudRepositoryErrorDetails` (or null);
     * otherwise whatever the body carried.
     */
    readonly details: unknown,
    message: string,
    /**
     * The response's `Retry-After` in seconds when it carried a usable one,
     * else null. Only the delta-seconds form is honored; the HTTP-date form
     * reads as null rather than as a wrong number.
     */
    readonly retryAfterSeconds: number | null = null,
    /**
     * True only for a repository or GitHub connection code the fixed table
     * marks retryable (busy, failed setup, rate limit, outage, pending
     * adoption). False for every other error.
     */
    readonly retryable: boolean = false,
    /**
     * Set when the server refused the send at the own-key compute cap
     * (`OWN_KEY_COMPUTE_LIMIT`, CAN-7502), which `code` reads as
     * `INSUFFICIENT_CREDITS`: the reset time, or null when the body had none.
     */
    readonly ownKeyLimit: { readonly resetsAt: string | null } | null = null,
  ) {
    super(message);
    this.name = 'CloudRequestError';
  }
}

/** The cap refusal a body's error carries, or null for any other error. */
export function ownKeyLimitOf(
  code: unknown,
  resetsAt: unknown,
): { readonly resetsAt: string | null } | null {
  if (code !== 'OWN_KEY_COMPUTE_LIMIT') return null;
  return { resetsAt: typeof resetsAt === 'string' ? resetsAt : null };
}

/**
 * Only reached when the body is NOT Canopy's structured error envelope: an
 * HTML page from the edge, a proxy, a gateway. The status and code stay on the
 * error for diagnostics; the sentence a person reads never names a URL, an
 * HTTP status or an internal noun.
 */
export const GENERIC_FAILURE_MESSAGE = 'Something went wrong. Try again.';

// `readRetryAfterSeconds` moved to `@canopy/protocol/settings/cloud-retry-after`
// so the shared GitHub repository client reads the header the same way.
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
  // A repository code with the wrong status is not this contract's answer;
  // trust none of it.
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

/** The `CloudRequestError` for a non-2xx response (consumes its body). */
export async function cloudRequestErrorFromResponse(
  response: Response,
): Promise<CloudRequestError> {
  let error = UNREADABLE;
  try {
    error = readErrorBody(await response.json(), response.status);
  } catch {
    // Non-JSON error bodies carry no code.
  }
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
