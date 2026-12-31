import type { CoreIntegrationCredentialValidateResult } from '@canopy/protocol/canopy-core';

/** Production Linear GraphQL endpoint; never derived from caller input. */
export const LINEAR_GRAPHQL_ENDPOINT = 'https://api.linear.app/graphql';

const LINEAR_VIEWER_QUERY = 'query viewer { viewer { name displayName } }';
const LINEAR_KEY_RE = /^[\x21-\x7e]{1,512}$/;
const LINEAR_JSON_CT_RE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;
const LINEAR_UNREACHABLE_TYPES = new Set([
  'feature not accessible',
  'ratelimited',
  'network error',
  'internal error',
]);
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function readBoundedBytes(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array | 'too_large' | 'failed'> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(new Error('aborted'));
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) return 'failed';
      const step = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) return 'failed';
      if (step.done) break;
      total += step.value.byteLength;
      if (total > 4 * 1024 * 1024) {
        void reader.cancel().catch(() => undefined);
        return 'too_large';
      }
      chunks.push(step.value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  } catch {
    void reader.cancel().catch(() => undefined);
    return 'failed';
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Pending read may still be unwinding after abort.
    }
  }
}

/** Probes a candidate Linear API token against `viewer`; stores nothing. */
export async function validateLinearApiToken(
  secret: string,
  options: {
    readonly signal?: AbortSignal;
    readonly send: typeof fetch;
    readonly endpoint?: string;
    readonly timeoutMs?: number;
  },
): Promise<CoreIntegrationCredentialValidateResult> {
  const apiKey = secret.trim();
  if (!LINEAR_KEY_RE.test(apiKey))
    return { valid: false, errorKind: 'invalid' };
  if (options.signal?.aborted)
    return { valid: false, errorKind: 'unreachable' };
  const signal = AbortSignal.any([
    AbortSignal.timeout(options.timeoutMs ?? 20_000),
    ...(options.signal ? [options.signal] : []),
  ]);
  let response: Response;
  try {
    response = await options.send(options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ query: LINEAR_VIEWER_QUERY, variables: {} }),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch {
    return { valid: false, errorKind: 'unreachable' };
  }
  const body = await readBoundedBytes(response, signal);
  if (body === 'too_large') return { valid: false, errorKind: 'invalid' };
  if (body === 'failed') return { valid: false, errorKind: 'unreachable' };

  let payload: unknown = null;
  let parsedJson = false;
  const ct = response.headers.get('content-type');
  if (ct !== null && LINEAR_JSON_CT_RE.test(ct)) {
    try {
      payload = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(body),
      );
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }
  const errors = isPlainRecord(payload) ? payload.errors : null;
  if (Array.isArray(errors) && errors.length > 0) {
    const ext =
      isPlainRecord(errors[0]) && isPlainRecord(errors[0].extensions)
        ? errors[0].extensions
        : null;
    const t = typeof ext?.type === 'string' ? ext.type : null;
    const errorKind =
      ext?.code === 'RATELIMITED' ||
      (t !== null && LINEAR_UNREACHABLE_TYPES.has(t))
        ? 'unreachable'
        : t === 'authentication error' || t === 'forbidden'
          ? 'unauthorized'
          : 'invalid';
    return { valid: false, errorKind };
  }
  if (!response.ok) {
    const s = response.status;
    return {
      valid: false,
      errorKind:
        s === 429 || (s >= 500 && s < 600)
          ? 'unreachable'
          : s >= 400 && s < 500
            ? 'unauthorized'
            : 'invalid',
    };
  }
  const viewer =
    parsedJson && isPlainRecord(payload) && isPlainRecord(payload.data)
      ? payload.data.viewer
      : null;
  if (
    !isPlainRecord(viewer) ||
    typeof viewer.name !== 'string' ||
    (viewer.displayName !== undefined &&
      viewer.displayName !== null &&
      typeof viewer.displayName !== 'string')
  )
    return { valid: false, errorKind: 'invalid' };
  const displayName = viewer.displayName ?? viewer.name;
  return displayName === '' ||
    displayName.length > 512 ||
    displayName.includes(apiKey)
    ? { valid: true }
    : { valid: true, displayName };
}
