// Test helper, not a test file (CAN-8151): relay URLs for arbitrary claims,
// signed with the configured secret but without the relay signers, exactly as
// a holder of the signing secret could mint them.

import { z } from 'zod';
import { createSignedToken } from '@/lib/email/signed-token';
import type { EnvSource } from '@/lib/config/env';
import { serverOrigin } from '../config';
import { STORAGE_TRANSFER_PATH } from '../paths';
import type { ObjectStoreName } from '../port';
import { STORAGE_TRANSFER_TOKEN_CONTEXT } from '../transfer-token';

const anyClaims = z.looseObject({ exp: z.number().int() });

export function forgedTransferUrl(
  claims: Record<string, unknown>,
  env: EnvSource = process.env,
): string {
  const token = createSignedToken(
    {
      context: STORAGE_TRANSFER_TOKEN_CONTEXT,
      schema: anyClaims,
      ttlSeconds: 60,
      purpose: 'forged storage transfer URLs',
    },
    claims,
    env,
  );
  return `${serverOrigin(env)}${STORAGE_TRANSFER_PATH}?token=${encodeURIComponent(token)}`;
}

/** An upload URL whose claims satisfy the relay's payload schema. */
export function forgedPutUrl(
  store: ObjectStoreName,
  key: string,
  length: number,
  env: EnvSource = process.env,
): string {
  return forgedTransferUrl(
    {
      op: 'put',
      store,
      key,
      length: String(length),
      headers: {},
      metadata: {},
    },
    env,
  );
}

/** A download URL whose claims satisfy the relay's payload schema. */
export function forgedGetUrl(
  store: ObjectStoreName,
  key: string,
  env: EnvSource = process.env,
): string {
  return forgedTransferUrl(
    { op: 'get', store, key, disposition: 'attachment' },
    env,
  );
}
