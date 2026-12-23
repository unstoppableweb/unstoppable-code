import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
} from '../../definitions';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  MCP_OAUTH_VALUE_MAX,
  VaultMcpOAuthDeclaredSubjectSchema,
} from '../vault/execution-secret';

/*
 * CAN-10813 (S2-2): the wire contracts of core-daemon's MCP OAuth sign-in,
 * inert. Defined and checked, but composed by no host until S2-3 serves them:
 * every call is refused before anything runs.
 *
 * Peer-only: every operation needs the credential write grant, which only
 * the launching desktop's proven peer (`peer && window === null`) can hold.
 * It ends in `.write` because the operations mutate MCP OAuth credentials
 * (the census's credential-handler rule). Never in the renderer relay,
 * Remote Control, the web core or the CLI. Electron main keeps the browser,
 * the listeners, the remote relay and the receipts, and hands each
 * redirect's query to `signIn.complete`.
 *
 * `signIn.start` supersedes `core.catalog.mcpServer.oauthLogin.start`. A
 * device (repository) server is always sent as a `device` subject, even when
 * its id is 32-hex; `declared` is for a server the caller resolved (a
 * plugin's).
 */

/** Peer-only: every MCP OAuth sign-in operation. */
export const CORE_INTEGRATION_MCP_OAUTH_GRANT =
  'core.integration.mcpOAuth.credential.write';

/** The relay and lease prefix every MCP OAuth operation shares. */
export const CORE_INTEGRATION_MCP_OAUTH_PREFIX = 'core.integration.mcpOAuth.';

export const CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES = {
  configNotFound: 'core.integration.mcpOAuth.configNotFound',
  unsupportedTransport: 'core.integration.mcpOAuth.unsupportedTransport',
  accountHandled: 'core.integration.mcpOAuth.accountHandled',
  clientIdUnavailable: 'core.integration.mcpOAuth.clientIdUnavailable',
  configurationChanged: 'core.integration.mcpOAuth.configurationChanged',
  grantChanged: 'core.integration.mcpOAuth.grantChanged',
  /** A newer start or a cancel ended the attempt. */
  cancelled: 'core.integration.mcpOAuth.cancelled',
  /** The start deadline passed before the flow started. */
  startExpired: 'core.integration.mcpOAuth.startExpired',
  verificationFailed: 'core.integration.mcpOAuth.verificationFailed',
  invalidCallbackPort: 'core.integration.mcpOAuth.invalidCallbackPort',
  /**
   * A remote start forced over a working sign-in, a page that would carry
   * the server's secrets to another computer, or a callback whose remote
   * session doesn't match its flow's. One code: the copy is the same.
   */
  remoteRefused: 'core.integration.mcpOAuth.remoteRefused',
  /** The token store can't be read or written now; never "signed out". */
  tokenStoreUnavailable: 'core.integration.mcpOAuth.tokenStoreUnavailable',
  /** The events stream can't resume from the cursor: re-read, then reopen. */
  snapshotRequired: 'core.integration.mcpOAuth.snapshotRequired',
} as const;

const C = CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES;
const START_CODES = [
  C.configNotFound,
  C.unsupportedTransport,
  C.accountHandled,
  C.clientIdUnavailable,
  C.configurationChanged,
  C.grantChanged,
  C.cancelled,
  C.startExpired,
  C.verificationFailed,
  C.invalidCallbackPort,
  C.remoteRefused,
  C.tokenStoreUnavailable,
] as const;

/** Main's SAFE_ID_RE, for device server and config ids. */
const SAFE_ID_PATTERN = /^[a-f0-9-]+$/;
/** A device server id: 256 is the most `serverPath` takes as a file name. */
const SafeServerId = z.string().min(1).max(256).regex(SAFE_ID_PATTERN);
/** A device config id: 512 is Portal's and main's toggle limit (`configSetEnabled`). */
const SafeConfigId = z.string().min(1).max(512).regex(SAFE_ID_PATTERN);
/** A server or config id of either subject kind. */
const SubjectId = z.string().min(1).max(512);
/** A started flow's id (main's 22-character `state`). */
const FlowId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/**
 * A token revision: `missing`, main's 64-hex SHA-256, or the daemon's
 * 22-character base64url.
 */
const TokenRevision = z.string().regex(/^(missing|[A-Za-z0-9_-]{1,128})$/);
/** An epoch ms deadline. */
const DeadlineMs = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/**
 * An opaque id main mints per remote sign-in target; a callback must name
 * the session its flow was started for.
 */
const RemoteSessionSchema = z.strictObject({
  session: z.string().min(1).max(128),
});
const ProxyPort = z.number().int().min(1).max(65_535);

export const CoreIntegrationMcpOAuthDeviceSubjectSchema = z.strictObject({
  kind: z.literal('device'),
  serverId: SafeServerId,
  configId: SafeConfigId,
});

/**
 * A start's subject: the vault's declared one, and a device one under the ids
 * main's sign-in and `token.clear` take. The vault's device subject stays
 * looser (see the checkpoint's next step), so a start's subject always reads.
 */
const CoreIntegrationMcpOAuthStartSubjectSchema = z.discriminatedUnion('kind', [
  CoreIntegrationMcpOAuthDeviceSubjectSchema,
  VaultMcpOAuthDeclaredSubjectSchema,
]);

/**
 * A plain start, or a keyed one (CAN-4126). A keyed start takes a device
 * subject only, is never forced (the forced clear would drop the grant it is
 * fenced to), is never remote and needs a start deadline. When both
 * `startDeadlineMs` and `_meta.deadlineAt` are set, the earlier one wins.
 */
export const CoreIntegrationMcpOAuthSignInStartParamsSchema = z.union([
  z.strictObject({
    subject: CoreIntegrationMcpOAuthStartSubjectSchema,
    proxyPort: ProxyPort,
    force: z.boolean().optional(),
    /** Another computer opens the page and catches the redirect (CAN-7788). */
    remote: RemoteSessionSchema.optional(),
    rejectedOAuthTokenRevision: TokenRevision.optional(),
    startDeadlineMs: DeadlineMs.optional(),
  }),
  z.strictObject({
    subject: CoreIntegrationMcpOAuthDeviceSubjectSchema,
    proxyPort: ProxyPort,
    force: z.literal(false).optional(),
    keyed: z.strictObject({
      /** The daemon-minted configuration revision the attempt is fenced to. */
      configurationRevision: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    rejectedOAuthTokenRevision: TokenRevision.optional(),
    startDeadlineMs: DeadlineMs,
  }),
]);

/**
 * A URL built from a definition or discovery, under the bound rule
 * (`MCP_OAUTH_VALUE_MAX`): only the transport's message cap. Percent-encoding
 * grows a valid definition's URL up to 9× (a resource in a query 15×), and
 * discovery's endpoint, client id and scopes are unbounded, so any lower cap
 * could refuse a start whose flow already registered, or a whole status read.
 */
export const CORE_INTEGRATION_MCP_OAUTH_URL_MAX = MCP_OAUTH_VALUE_MAX;

export const CoreIntegrationMcpOAuthSignInStartResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('completed'),
      completion: z.enum(['already_authorized', 'no_auth_required']).optional(),
    }),
    z.strictObject({
      status: z.literal('started'),
      flowId: FlowId,
      authorizationUrl: z
        .string()
        .min(1)
        .max(CORE_INTEGRATION_MCP_OAUTH_URL_MAX),
      // The flow's loopback callback: under 40 characters.
      redirectUri: z.string().min(1).max(2048),
    }),
  ]);

/** The redirect's query, as main's listener or the remote relay received it. */
export const CoreIntegrationMcpOAuthSignInCompleteParamsSchema = z.strictObject(
  {
    flowId: FlowId,
    callback: z.strictObject({
      // Each as long as the redirect carried it: the provider mints them.
      // The code is exchanged once, never logged, persisted or returned.
      code: z
        .string()
        .min(1)
        .max(MCP_OAUTH_VALUE_MAX)
        .meta({ writeOnly: true })
        .optional(),
      error: z.string().max(MCP_OAUTH_VALUE_MAX).optional(),
      errorDescription: z.string().max(MCP_OAUTH_VALUE_MAX).optional(),
      iss: z.string().max(MCP_OAUTH_VALUE_MAX).optional(),
    }),
    /** The remote session the flow was started for; omitted for a local one. */
    via: RemoteSessionSchema.optional(),
  },
);

const CompletionStatusSchema = z.enum(['completed', 'failed', 'cancelled']);

export const CoreIntegrationMcpOAuthSignInCompleteResultSchema = z.strictObject(
  {
    success: z.boolean(),
    status: CompletionStatusSchema,
    /**
     * The daemon truncates it to fit, on a code-point boundary: a callback's
     * `error: errorDescription` is as long as the redirect carried it, and an
     * exchange failure's text is unbounded, so raising the cap wouldn't
     * remove the cut.
     */
    message: z.string().max(4096),
    serverId: SubjectId.optional(),
    configId: SubjectId.optional(),
  },
);

export const CoreIntegrationMcpOAuthSignInCancelParamsSchema = z.strictObject({
  flowId: FlowId,
});
export const CoreIntegrationMcpOAuthSignInCancelResultSchema = z.strictObject({
  status: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
});

export const CoreIntegrationMcpOAuthTokenClearParamsSchema = z.strictObject({
  serverId: SafeServerId,
  configId: SafeConfigId,
});
export const CoreIntegrationMcpOAuthTokenClearResultSchema = z.strictObject({
  cleared: z.boolean(),
});

const SecureStorageFailureSchema = z.strictObject({
  version: z.literal(1),
  code: z.enum([
    'SECURE_STORAGE_WRITE_REFUSED',
    'SECURE_STORAGE_READ_UNAVAILABLE',
    'SECURE_STORAGE_PROBE_FAILED',
    'SECURE_STORAGE_ENCRYPT_FAILED',
    'SECURE_STORAGE_DECRYPT_FAILED',
  ]),
  operation: z.enum(['read', 'write', 'probe']),
  state: z.enum(['secure', 'unknown', 'unavailable', 'locked']),
  backend: z.string().max(256).nullable(),
  retryable: z.boolean(),
});

export const CORE_INTEGRATION_MCP_OAUTH_STATUS_SUBJECTS_MAX = 512;

/** One config to read facts for; device and declared subjects look the same. */
export const CoreIntegrationMcpOAuthStatusSubjectSchema = z.strictObject({
  serverId: SubjectId,
  configId: SubjectId,
  binding: z.strictObject({
    /** The definition's URL without its fragment; null when it doesn't parse. */
    upstreamUrl: z.string().max(CORE_INTEGRATION_MCP_OAUTH_URL_MAX).nullable(),
    upstreamUrlError: z.string().max(1024).optional(),
    clientIdConfigured: z.boolean(),
    tokenUrlConfigured: z.boolean(),
  }),
});

export const CoreIntegrationMcpOAuthStatusReadParamsSchema = z.strictObject({
  subjects: z
    .array(CoreIntegrationMcpOAuthStatusSubjectSchema)
    .min(1)
    .max(CORE_INTEGRATION_MCP_OAUTH_STATUS_SUBJECTS_MAX),
});

/** Non-secret facts about one config's stored sign-in; never a token. */
export const CoreIntegrationMcpOAuthStatusFactsSchema = z.strictObject({
  hasStoredToken: z.boolean(),
  bindingMatches: z.boolean(),
  hasRefreshToken: z.boolean(),
  refreshConfigured: z.boolean(),
  expiresAt: z.string().max(64).optional(),
  /** The daemon truncates it to fit, on a code-point boundary. */
  lastError: z.string().max(4096).optional(),
  authErrorRevision: z.string().max(64).optional(),
  /** The tools-cache fingerprint input; `missing` without a record. */
  revision: TokenRevision,
  secureStorageFailure: SecureStorageFailureSchema.optional(),
  readError: z.string().max(1024).optional(),
});

/** One result per subject, in order. */
export const CoreIntegrationMcpOAuthStatusReadResultSchema = z.strictObject({
  facts: z
    .array(CoreIntegrationMcpOAuthStatusFactsSchema)
    .max(CORE_INTEGRATION_MCP_OAUTH_STATUS_SUBJECTS_MAX),
});

/**
 * A stored sign-in changed. Adding a reason needs a version bump. `resync`
 * says "re-read now" (on open, and after a write whose outcome is unknown).
 */
export const CoreIntegrationMcpOAuthEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('changed'),
    serverId: SubjectId,
    configId: SubjectId,
    reason: z.enum([
      'saved',
      'refreshed',
      'cleared',
      'invalidated',
      'errored',
      'migrated',
      'regranted',
    ]),
    revision: TokenRevision,
  }),
  z.strictObject({ kind: z.literal('resync') }),
]);
export const CoreIntegrationMcpOAuthEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export type CoreIntegrationMcpOAuthSignInStartParams = z.output<
  typeof CoreIntegrationMcpOAuthSignInStartParamsSchema
>;
export type CoreIntegrationMcpOAuthSignInStartResult = z.output<
  typeof CoreIntegrationMcpOAuthSignInStartResultSchema
>;
export type CoreIntegrationMcpOAuthSignInCompleteParams = z.output<
  typeof CoreIntegrationMcpOAuthSignInCompleteParamsSchema
>;
export type CoreIntegrationMcpOAuthSignInCompleteResult = z.output<
  typeof CoreIntegrationMcpOAuthSignInCompleteResultSchema
>;
export type CoreIntegrationMcpOAuthStatusFacts = z.output<
  typeof CoreIntegrationMcpOAuthStatusFactsSchema
>;
export type CoreIntegrationMcpOAuthEvent = z.output<
  typeof CoreIntegrationMcpOAuthEventSchema
>;

const peerOnly = {
  plane: 'core',
  domain: 'integration',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_INTEGRATION_MCP_OAUTH_GRANT],
} as const;

export const CORE_INTEGRATION_MCP_OAUTH_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.mcpOAuth.status.read': defineCanopyQuery({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthStatusReadParamsSchema,
      result: CoreIntegrationMcpOAuthStatusReadResultSchema,
      error: inherentOperationErrorSchema([C.tokenStoreUnavailable]),
      idempotency: 'inherent',
    }),
  });

export const CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.mcpOAuth.signIn.start': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInStartParamsSchema,
      result: CoreIntegrationMcpOAuthSignInStartResultSchema,
      error: keyedOperationErrorSchema(START_CODES),
      idempotency: 'keyed',
      // An abandoned start may already have cleared a token or started a
      // flow: the caller retries with its key, never reads it as cancelled.
      abandonedRetry: 'same_idempotency_key',
    }),
    'core.integration.mcpOAuth.signIn.complete': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInCompleteParamsSchema,
      result: CoreIntegrationMcpOAuthSignInCompleteResultSchema,
      // A flow completes at most once and its code is exchanged once, so no
      // error invites a replay (as every other `none` operation's).
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([C.remoteRefused]).optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
      idempotency: 'none',
    }),
    'core.integration.mcpOAuth.signIn.cancel': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInCancelParamsSchema,
      result: CoreIntegrationMcpOAuthSignInCancelResultSchema,
      // Every outcome, an unknown flow included, is a result.
      error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
        retry: CanopyQueryRetryDirectiveSchema,
      }),
      idempotency: 'inherent',
    }),
    'core.integration.mcpOAuth.token.clear': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthTokenClearParamsSchema,
      result: CoreIntegrationMcpOAuthTokenClearResultSchema,
      // A replay could clear a sign-in saved after it: a clear whose put
      // the vault can't confirm answers outcome-unknown, retry `never`.
      error: inherentOperationErrorSchema([
        C.tokenStoreUnavailable,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
      idempotency: 'inherent',
    }),
  });

export const CORE_INTEGRATION_MCP_OAUTH_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.integration.mcpOAuth.events': defineCanopyStream({
      ...peerOnly,
      idempotency: 'inherent',
      params: CoreIntegrationMcpOAuthEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreIntegrationMcpOAuthEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: inherentOperationErrorSchema([
          C.tokenStoreUnavailable,
          C.snapshotRequired,
        ]).nullable(),
      }),
      error: inherentOperationErrorSchema([
        C.tokenStoreUnavailable,
        C.snapshotRequired,
      ]),
    }),
  });

/** Every MCP OAuth operation: peer-only, lease-bound, never relayed. */
export const CORE_INTEGRATION_MCP_OAUTH_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_INTEGRATION_MCP_OAUTH_QUERY_DEFINITIONS),
  ...Object.keys(CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_INTEGRATION_MCP_OAUTH_STREAM_DEFINITIONS),
];
