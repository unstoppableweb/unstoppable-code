import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

/*
 * Account proxy session attribution (`account-proxy:session-accounts`,
 * CAN-9912 L6 row 33): which proxy accounts served each chat session's
 * requests, derived from the proxy's `X-CPA-TRACE-ID` response headers.
 *
 * core-daemon holds the bounded in-memory LRU attribution registry and answers
 * `core.integration.accountProxy.sessionAccounts.list` as the launching
 * desktop's proven peer. While the loopback broker remains in Electron main
 * (CAN-6997), main records each proxied response through
 * `core.integration.accountProxy.sessionAccounts.record`; once the broker
 * moves to core-daemon it writes to the same store directly.
 *
 * Only non-secret attribution metadata crosses this boundary (session key,
 * connection id, account authIndex, display label, provider name, request
 * count and current-account flag). No management key, client key, token or
 * host path is ever sent or stored here.
 */

/** Only the launching desktop's proven peer holds it. */
export const CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS = {
  host: 'core.integration.accountProxy.sessionAccounts.host',
} as const;

const SESSION_ID = z.string().min(1).max(1_024);
const CONNECTION_ID = z.string().min(1).max(256);
const AUTH_INDEX = z.string().min(1).max(64);
const LABEL = z.string().max(1_024);
const PROVIDER = z.string().max(128);
const POSITIVE_COUNT = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const RECORD_INCREMENT_MAX = 1_000_000;
export const CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS = 512;

/** One proxy account that served requests for a chat session. */
export const CoreIntegrationAccountProxySessionAccountSchema = z.strictObject({
  connectionId: CONNECTION_ID,
  authIndex: AUTH_INDEX,
  label: LABEL.nullable(),
  provider: PROVIDER.nullable(),
  requests: POSITIVE_COUNT,
  current: z.boolean(),
});
export type CoreIntegrationAccountProxySessionAccount = z.output<
  typeof CoreIntegrationAccountProxySessionAccountSchema
>;

export const CoreIntegrationAccountProxySessionAccountsListParamsSchema =
  z.strictObject({
    sessionId: SESSION_ID,
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreIntegrationAccountProxySessionAccountsListParams = z.output<
  typeof CoreIntegrationAccountProxySessionAccountsListParamsSchema
>;

export const CoreIntegrationAccountProxySessionAccountsListResultSchema =
  z.strictObject({
    /** Identifies this daemon store instance; changes after a daemon restart. */
    storeInstanceId: z.string().uuid(),
    accounts: z
      .array(CoreIntegrationAccountProxySessionAccountSchema)
      .max(CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS),
  });
export type CoreIntegrationAccountProxySessionAccountsListResult = z.output<
  typeof CoreIntegrationAccountProxySessionAccountsListResultSchema
>;

/** One proxy account entry in an atomic whole-session snapshot replacement. */
export const CoreIntegrationAccountProxySessionSnapshotAccountSchema =
  z.strictObject({
    authIndex: AUTH_INDEX,
    label: LABEL.nullable().optional(),
    provider: PROVIDER.nullable().optional(),
    requests: POSITIVE_COUNT,
    current: z.boolean(),
  });
export type CoreIntegrationAccountProxySessionSnapshotAccount = z.output<
  typeof CoreIntegrationAccountProxySessionSnapshotAccountSchema
>;

export const CoreIntegrationAccountProxySessionAccountsRecordParamsSchema = z
  .strictObject({
    sessionId: SESSION_ID,
    connectionId: CONNECTION_ID,
    authIndex: AUTH_INDEX.optional(),
    label: LABEL.nullable().optional(),
    provider: PROVIDER.nullable().optional(),
    /**
     * Whether this response updates the session's current account (default
     * true). Token counts and failed attempts pass false so they increment
     * request counts without changing `current`.
     */
    movesChat: z.boolean().optional(),
    /** Request increment to add (default 1) for a single-response record. */
    requests: z.number().int().positive().max(RECORD_INCREMENT_MAX).optional(),
    /**
     * Atomically replaces the entire stored account map for `sessionId` in one
     * instruction (used when replaying a session snapshot after a daemon
     * restart or missed background record). Mutually exclusive with single
     * response fields (`authIndex`, `label`, `provider`, `movesChat`,
     * `requests`).
     */
    replaceAccounts: z
      .array(CoreIntegrationAccountProxySessionSnapshotAccountSchema)
      .min(1)
      .max(CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS)
      .optional(),
    /** Optional monotonic publisher sequence for retry deduplication. */
    publisherId: z.string().uuid().optional(),
    seq: POSITIVE_COUNT.optional(),
    _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.publisherId === undefined) !== (value.seq === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: value.publisherId === undefined ? ['publisherId'] : ['seq'],
        message: 'publisherId and seq must be provided together.',
      });
    }
    if (value.replaceAccounts !== undefined) {
      if (
        value.authIndex !== undefined ||
        value.label !== undefined ||
        value.provider !== undefined ||
        value.movesChat !== undefined ||
        value.requests !== undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['replaceAccounts'],
          message:
            'replaceAccounts cannot be combined with single-response fields.',
        });
      }
      const seen = new Set<string>();
      let currentCount = 0;
      for (let i = 0; i < value.replaceAccounts.length; i += 1) {
        const entry = value.replaceAccounts[i];
        if (!entry) continue;
        if (seen.has(entry.authIndex)) {
          ctx.addIssue({
            code: 'custom',
            path: ['replaceAccounts', i, 'authIndex'],
            message: 'replaceAccounts must not repeat an authIndex.',
          });
        }
        seen.add(entry.authIndex);
        if (entry.current) {
          currentCount += 1;
          if (currentCount > 1) {
            ctx.addIssue({
              code: 'custom',
              path: ['replaceAccounts', i, 'current'],
              message: 'replaceAccounts may mark at most one account current.',
            });
          }
        }
      }
    } else if (value.authIndex === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['authIndex'],
        message: 'authIndex is required unless replaceAccounts is provided.',
      });
    }
  });
export type CoreIntegrationAccountProxySessionAccountsRecordParams = z.output<
  typeof CoreIntegrationAccountProxySessionAccountsRecordParamsSchema
>;

export const CoreIntegrationAccountProxySessionAccountsRecordResultSchema =
  z.strictObject({
    storeInstanceId: z.string().uuid(),
    recorded: z.boolean(),
    accounts: z
      .array(CoreIntegrationAccountProxySessionAccountSchema)
      .max(CORE_INTEGRATION_ACCOUNT_PROXY_MAX_SESSION_ACCOUNTS),
  });
export type CoreIntegrationAccountProxySessionAccountsRecordResult = z.output<
  typeof CoreIntegrationAccountProxySessionAccountsRecordResultSchema
>;

const SESSION_ACCOUNTS_ERROR_SCHEMA = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.accountProxy.sessionAccounts.list': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [
        CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host,
      ],
      params: CoreIntegrationAccountProxySessionAccountsListParamsSchema,
      result: CoreIntegrationAccountProxySessionAccountsListResultSchema,
      error: SESSION_ACCOUNTS_ERROR_SCHEMA,
    }),
  });

export const CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.accountProxy.sessionAccounts.record':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'integration',
        version: 1,
        placement: 'core-only',
        idempotency: 'none',
        requiredGrants: [
          CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host,
        ],
        params: CoreIntegrationAccountProxySessionAccountsRecordParamsSchema,
        result: CoreIntegrationAccountProxySessionAccountsRecordResultSchema,
        error: SESSION_ACCOUNTS_ERROR_SCHEMA,
      }),
  });

export const CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_OPERATIONS = [
  'core.integration.accountProxy.sessionAccounts.list',
  'core.integration.accountProxy.sessionAccounts.record',
] as const;
