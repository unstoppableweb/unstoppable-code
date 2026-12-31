import { z } from 'zod';

export const PIPELINE_RELAY_RUNNER_PATH = '/v1/runner';

export const PIPELINE_RELAY_CORE_PATH = '/v1/core';

export const PIPELINE_RELAY_SUBPROTOCOL = 'canopy-pipeline-relay.v1';

export const PIPELINE_RELAY_TOKEN_SUBPROTOCOL_PREFIX =
  'canopy-pipeline-relay-token.';

export function pipelineRelaySubprotocols(token: string): string[] {
  return [
    PIPELINE_RELAY_SUBPROTOCOL,
    `${PIPELINE_RELAY_TOKEN_SUBPROTOCOL_PREFIX}${token}`,
  ];
}

export function pipelineRelayTokenFromSubprotocols(
  offered: ReadonlyArray<string>,
): string | null {
  if (!offered.includes(PIPELINE_RELAY_SUBPROTOCOL)) return null;
  const tokens = offered.filter((entry) =>
    entry.startsWith(PIPELINE_RELAY_TOKEN_SUBPROTOCOL_PREFIX),
  );
  const token = tokens[0]?.slice(
    PIPELINE_RELAY_TOKEN_SUBPROTOCOL_PREFIX.length,
  );
  return tokens.length === 1 && token !== undefined && token.length > 0
    ? token
    : null;
}

export const PIPELINE_RELAY_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export const PIPELINE_RELAY_CORE_TOKEN_TTL_MS = 60_000;

export const PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS = 24 * 60 * 60_000;

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const leaseEpoch = z.number().int().min(1).max(2_147_483_647);
const expiresAt = z.number().int().positive();

export const PipelineRelayRunnerClaimsSchema = z.strictObject({
  v: z.literal(1),
  role: z.literal('runner'),
  delegationId: uuid,
  leaseEpoch,
  credentialId: uuid,
  expiresAt,
});
export type PipelineRelayRunnerClaims = z.infer<
  typeof PipelineRelayRunnerClaimsSchema
>;

export const PipelineRelayCoreClaimsSchema = z.strictObject({
  v: z.literal(1),
  role: z.literal('core'),
  delegationId: uuid,
  leaseEpoch,
  expiresAt,
});
export type PipelineRelayCoreClaims = z.infer<
  typeof PipelineRelayCoreClaimsSchema
>;

export const PipelineRelayTokenClaimsSchema = z.discriminatedUnion('role', [
  PipelineRelayRunnerClaimsSchema,
  PipelineRelayCoreClaimsSchema,
]);
export type PipelineRelayTokenClaims = z.infer<
  typeof PipelineRelayTokenClaimsSchema
>;

export function canonicalPipelineRelayClaims(
  claims: PipelineRelayTokenClaims,
): PipelineRelayTokenClaims {
  const parsed = PipelineRelayTokenClaimsSchema.parse(claims);
  return parsed.role === 'runner'
    ? {
        v: parsed.v,
        role: parsed.role,
        delegationId: parsed.delegationId,
        leaseEpoch: parsed.leaseEpoch,
        credentialId: parsed.credentialId,
        expiresAt: parsed.expiresAt,
      }
    : {
        v: parsed.v,
        role: parsed.role,
        delegationId: parsed.delegationId,
        leaseEpoch: parsed.leaseEpoch,
        expiresAt: parsed.expiresAt,
      };
}

export const PIPELINE_RELAY_CLOSE_CODES = {
  shuttingDown: 1001,
  invalidMessage: 4400,
  unauthorized: 4401,
  replaced: 4408,
  superseded: 4409,
  staleEpoch: 4410,
  stalled: 4411,
} as const;

export const PIPELINE_RELAY_ATTACHED_METHOD = 'pipeline.relay.attached';
export const PIPELINE_RELAY_DETACHED_METHOD = 'pipeline.relay.detached';
export const PIPELINE_RELAY_ACCEPT_METHOD = 'pipeline.relay.accept';
export const PIPELINE_RELAY_REFUSE_METHOD = 'pipeline.relay.refuse';

const attachment = z.strictObject({
  credentialId: uuid,
  leaseEpoch,
  attachmentId: uuid,
});

export const PipelineRelayAttachedSchema = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.literal(PIPELINE_RELAY_ATTACHED_METHOD),
  params: attachment,
});
export type PipelineRelayAttached = z.infer<typeof PipelineRelayAttachedSchema>;

export const PipelineRelayDetachedSchema = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.literal(PIPELINE_RELAY_DETACHED_METHOD),
  params: attachment,
});
export type PipelineRelayDetached = z.infer<typeof PipelineRelayDetachedSchema>;

export const PipelineRelayAcceptSchema = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.literal(PIPELINE_RELAY_ACCEPT_METHOD),
  params: z.strictObject({ attachmentId: uuid }),
});
export type PipelineRelayAccept = z.infer<typeof PipelineRelayAcceptSchema>;

export const PipelineRelayRefuseSchema = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.literal(PIPELINE_RELAY_REFUSE_METHOD),
  params: z.strictObject({ attachmentId: uuid }),
});
export type PipelineRelayRefuse = z.infer<typeof PipelineRelayRefuseSchema>;

const CONTROL_METHODS: ReadonlySet<unknown> = new Set([
  PIPELINE_RELAY_ATTACHED_METHOD,
  PIPELINE_RELAY_DETACHED_METHOD,
  PIPELINE_RELAY_ACCEPT_METHOD,
  PIPELINE_RELAY_REFUSE_METHOD,
]);

export function isPipelineRelayControlMethod(method: unknown): boolean {
  return CONTROL_METHODS.has(method);
}

export const PIPELINE_SESSION_LEASE_METHOD = 'pipeline.session.lease';

export const PipelineSessionLeaseSchema = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.literal(PIPELINE_SESSION_LEASE_METHOD),
  params: z.strictObject({ leaseEpoch, expiresAt }),
});
export type PipelineSessionLease = z.infer<
  typeof PipelineSessionLeaseSchema
>['params'];

export const PIPELINE_SESSION_VERSION = 1;
export const PIPELINE_SESSION_LABEL = 'canopy-pipeline-session/v1';

const SESSION_FRAME_OVERHEAD_BYTES = 128;
const SESSION_TAG_BYTES = 16;

export const PIPELINE_SESSION_MAX_PLAINTEXT_BYTES =
  Math.floor(
    ((PIPELINE_RELAY_MAX_MESSAGE_BYTES - SESSION_FRAME_OVERHEAD_BYTES) * 3) / 4,
  ) - SESSION_TAG_BYTES;

const bytes32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const nonce = bytes32;
const mac = bytes32;

export const PipelineSessionHelloSchema = z.strictObject({
  v: z.literal(PIPELINE_SESSION_VERSION),
  t: z.literal('hello'),
  nonce,
  mac: mac.optional(),
});

export const PipelineSessionReadySchema = z.strictObject({
  v: z.literal(PIPELINE_SESSION_VERSION),
  t: z.literal('ready'),
  mac,
});

export const PipelineSessionDataSchema = z.strictObject({
  v: z.literal(PIPELINE_SESSION_VERSION),
  t: z.literal('data'),
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  ct: z
    .string()
    .min(22)
    .refine((value) => !/[^A-Za-z0-9_-]/.test(value)),
});

export const PipelineSessionFrameSchema = z.discriminatedUnion('t', [
  PipelineSessionHelloSchema,
  PipelineSessionReadySchema,
  PipelineSessionDataSchema,
]);
export type PipelineSessionFrame = z.infer<typeof PipelineSessionFrameSchema>;

function messageObject(text: string): object | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : null;
}

export type PipelineRelayCoreMessageCheck =
  | { readonly kind: 'forward' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'accept'; readonly attachmentId: string }
  | { readonly kind: 'refuse'; readonly attachmentId: string };

export function checkPipelineRelayCoreMessage(
  text: string,
): PipelineRelayCoreMessageCheck {
  const value = messageObject(text);
  if (value === null) return { kind: 'invalid' };
  if ('method' in value && isPipelineRelayControlMethod(value.method)) {
    const accept = PipelineRelayAcceptSchema.safeParse(value);
    if (accept.success)
      return { kind: 'accept', attachmentId: accept.data.params.attachmentId };
    const refuse = PipelineRelayRefuseSchema.safeParse(value);
    if (refuse.success)
      return { kind: 'refuse', attachmentId: refuse.data.params.attachmentId };
    return { kind: 'invalid' };
  }
  return PipelineSessionFrameSchema.safeParse(value).success
    ? { kind: 'forward' }
    : { kind: 'invalid' };
}

export type PipelineRelayRunnerMessageCheck = 'forward' | 'invalid' | 'control';

export function checkPipelineRelayRunnerMessage(
  text: string,
): PipelineRelayRunnerMessageCheck {
  const value = messageObject(text);
  if (value === null) return 'invalid';
  if ('method' in value && isPipelineRelayControlMethod(value.method))
    return 'control';
  return PipelineSessionFrameSchema.safeParse(value).success
    ? 'forward'
    : 'invalid';
}

export * from './activation';
export * from './capabilities';
