import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import { inherentOperationErrorSchema } from './shared';

export const CORE_PROVIDER_SIGN_IN_GRANT = 'core.providerAuth.signIn' as const;

export const CORE_PROVIDER_SIGN_IN_ERROR_CODES = [
  'core.providerAuth.accountHeld',
  'core.providerAuth.desktopConnected',
  'core.providerAuth.signInBusy',
  'core.providerAuth.signInNotFound',
  'core.providerAuth.signInUnavailable',
] as const;

const AttemptIdSchema = z.uuid();

export const CoreProviderSignInStartParamsSchema = z.strictObject({
  provider: z.literal('codex'),
  method: z.literal('deviceCode'),
  replace: z.literal(true).optional(),
});
export const CoreProviderSignInStartResultSchema = z.strictObject({
  attemptId: AttemptIdSchema,
  verificationUrl: z
    .string()
    .max(2_048)
    .regex(/^https:\/\/[\x21-\x7e]+$/),
  userCode: z.string().regex(/^[A-Za-z0-9-]{4,64}$/),
  expiresAt: z.iso.datetime(),
  credentialHome: z.string().min(1).max(4_096).nullable(),
});

export const CoreProviderSignInGetParamsSchema = z.strictObject({
  attemptId: AttemptIdSchema,
});
export const CoreProviderSignInGetResultSchema = z.strictObject({
  state: z.enum([
    'waiting',
    'checking',
    'succeeded',
    'unconfirmed',
    'failed',
    'expired',
  ]),
});

export type CoreProviderSignInStartParams = z.output<
  typeof CoreProviderSignInStartParamsSchema
>;
export type CoreProviderSignInStartResult = z.output<
  typeof CoreProviderSignInStartResultSchema
>;
export type CoreProviderSignInGetResult = z.output<
  typeof CoreProviderSignInGetResultSchema
>;
export type CoreProviderSignInState = CoreProviderSignInGetResult['state'];

export const CORE_PROVIDER_SIGN_IN_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.providerAuth.signIn.get': defineCanopyQuery({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_SIGN_IN_GRANT],
      idempotency: 'inherent',
      params: CoreProviderSignInGetParamsSchema,
      result: CoreProviderSignInGetResultSchema,
      error: inherentOperationErrorSchema(CORE_PROVIDER_SIGN_IN_ERROR_CODES),
    }),
  });

export const CORE_PROVIDER_SIGN_IN_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.providerAuth.signIn.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'providerAuth',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_PROVIDER_SIGN_IN_GRANT],
      idempotency: 'none',
      params: CoreProviderSignInStartParamsSchema,
      result: CoreProviderSignInStartResultSchema,
      error: inherentOperationErrorSchema(CORE_PROVIDER_SIGN_IN_ERROR_CODES),
    }),
  });

export const CORE_PROVIDER_SIGN_IN_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PROVIDER_SIGN_IN_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PROVIDER_SIGN_IN_INSTRUCTION_DEFINITIONS),
];
