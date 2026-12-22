import { z } from 'zod';
import {
  ACCOUNT_PROXY_ROUTING_STRATEGIES,
  type PreferencesData,
} from '../../../preferences/types';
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

// The public, keyed accountProxy.connect proposal takes a management key.
// These private operations never take one. The proven desktop applies the
// result against its original key/launch and checks the connection again.
export const ACCOUNT_PROXY_DESKTOP_GRANT =
  'core.integration.accountProxy.desktop.host';
const common = {
  plane: 'core',
  domain: 'integration',
  version: 1,
  placement: 'core-only',
  requiredGrants: [ACCOUNT_PROXY_DESKTOP_GRANT],
  error: CanopyErrorPayloadSchema.extend({
    code: z.never().optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  }),
} as const;
const query = { ...common, idempotency: 'inherent' } as const;
const instruction = { ...common, idempotency: 'none' } as const;
const read = { _meta: CanopyQueryRequestMetadataSchema.optional() };
const write = {
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};
const authIndex = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const connectionId = z.string().min(1).max(256);
const url = z.string().min(1).max(8192);
const connection = z.strictObject({
  id: connectionId,
  url,
  kind: z.enum(['server', 'local', 'device']),
});
const strategy = z.enum(ACCOUNT_PROXY_ROUTING_STRATEGIES);
const settings = z.strictObject({
  optedIn: z.boolean(),
  connection: connection.nullable(),
  keepChatOnOneAccount: z.boolean(),
  routeClaude: z.boolean(),
  routeCodex: z.boolean(),
  startWithApp: z.boolean(),
  localRoutingStrategy: strategy.nullable(),
});
export type AccountProxyDesktopSettings = z.output<typeof settings>;

/** Same projection for the authority and the desktop broker’s commit fence. */
export function accountProxySettings(
  prefs: Partial<PreferencesData>,
): AccountProxyDesktopSettings {
  return {
    optedIn: prefs.accountProxyEnabled === true,
    connection: prefs.accountProxyConnection ?? null,
    keepChatOnOneAccount: prefs.accountProxyKeepChatOnOneAccount !== false,
    routeClaude: prefs.accountProxyRouteClaude !== false,
    routeCodex: prefs.accountProxyRouteCodex !== false,
    startWithApp: prefs.accountProxyLocalStartWithApp !== false,
    localRoutingStrategy: prefs.accountProxyLocalRoutingStrategy ?? null,
  };
}

const harness = z.enum(['claude', 'codex']);
const blocker = z.enum([
  'disabled',
  'model',
  'shared-prefix',
  'needs-prefix',
  'forced-prefix',
  'unknown',
  'unverified',
]);
const candidate = z.strictObject({
  authIndex,
  disabled: z.boolean(),
  routeBlocker: blocker.nullable(),
  models: z.array(z.string().max(512)).max(512).nullable(),
});
export type AccountProxyPinCandidate = z.output<typeof candidate>;
const chat = {
  harness,
  model: z.string().max(512).optional(),
};
const option = z.strictObject({ authIndex, blocker: blocker.nullable() });
const pinView = z.strictObject({
  ...read,
  ...chat,
  connectionId: connectionId.nullable(),
  candidates: z.array(candidate).max(5000),
});
const pinChange = z.strictObject({
  ...write,
  ...chat,
  choice: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('automatic') }),
    z.strictObject({
      kind: z.literal('direct'),
      blocked: z.boolean(),
      atCapacity: z.boolean(),
    }),
    z.strictObject({ kind: z.literal('pin'), connectionId, candidate }),
  ]),
});
export type AccountProxyDesktopPinView = z.input<typeof pinView>;
export type AccountProxyDesktopPinChange = z.input<typeof pinChange>;
const account = {
  ...write,
  authIndex,
  source: z.enum(['api-key', 'sign-in']).nullable(),
  hasFile: z.boolean(),
};
const denied = z.strictObject({
  ok: z.literal(false),
  reason: z.enum(['disconnected', 'server-only']),
});
const cleanup = z.enum(['stop', 'revoke', 'none']);
// The broker keeps a synchronous mirror for in-flight replies. Keep the
// wire as ordered entries so session keys never become object properties.
const session = z.string().min(1).max(1024);
const storedPin = z.strictObject({
  harness,
  connectionId,
  authIndex,
  source: z.enum(['api-key', 'sign-in']),
  provider: z.string().max(512),
  label: z.string().max(4096),
  pinnedAt: z.number().nonnegative(),
  prefix: z.string().min(1).max(2048),
});
const direct = z.strictObject({
  harness: z.literal('claude'),
  chosenAt: z.number().nonnegative(),
});
const pending = z.strictObject({
  harness,
  requestedAt: z.number().nonnegative(),
  chat: z.strictObject({
    projectId: session,
    worktreeId: session,
    chatId: session,
  }),
  choice: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('automatic') }),
    z.strictObject({ kind: z.literal('direct') }),
    z.strictObject({ kind: z.literal('pin'), pin: storedPin }),
  ]),
});
export const AccountProxyPinStateSchema = z.strictObject({
  pins: z.array(z.strictObject({ key: session, value: storedPin })).max(5000),
  direct: z.array(z.strictObject({ key: session, value: direct })).max(5000),
  pending: z.array(z.strictObject({ key: session, value: pending })).max(5000),
});
export type AccountProxyPinState = z.output<typeof AccountProxyPinStateSchema>;
const revision = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
export const ACCOUNT_PROXY_DESKTOP_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.accountProxy.desktop.status': defineCanopyQuery({
      ...query,
      params: z.strictObject({
        ...read,
        refresh: z.boolean(),
        refreshUsage: z.boolean(),
      }),
      result: z.strictObject({
        settings,
        refresh: z.boolean(),
        refreshUsage: z.boolean(),
      }),
    }),
    'core.integration.accountProxy.desktop.chatPin': defineCanopyQuery({
      ...query,
      params: pinView,
      result: z.strictObject({
        enabled: z.boolean(),
        options: z.array(option).max(5000),
      }),
    }),
  });
export const ACCOUNT_PROXY_DESKTOP_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.accountProxy.desktop.pins.load': defineCanopyInstruction({
      ...instruction,
      params: z.strictObject(write),
      result: z.strictObject({ revision, state: AccountProxyPinStateSchema }),
    }),
    'core.integration.accountProxy.desktop.pins.save': defineCanopyInstruction({
      ...instruction,
      params: z.strictObject({
        ...write,
        revision,
        state: AccountProxyPinStateSchema,
      }),
      result: z.strictObject({ revision }),
    }),
    'core.integration.accountProxy.desktop.connect': defineCanopyInstruction({
      ...instruction,
      params: z.strictObject({
        ...write,
        url: url.max(2048),
        hasKey: z.boolean(),
      }),
      result: z.discriminatedUnion('ok', [
        z.strictObject({
          ok: z.literal(false),
          code: z.enum([
            'unexpected',
            'unauthorized',
            'invalid-url',
            'insecure-url',
          ]),
        }),
        z.strictObject({
          ok: z.literal(true),
          connection: z.strictObject({
            id: connectionId,
            kind: z.literal('server'),
            url,
          }),
        }),
      ]),
    }),
    'core.integration.accountProxy.desktop.disconnect': defineCanopyInstruction(
      {
        ...instruction,
        params: z.strictObject({
          ...write,
          rejected: z.boolean(),
          fenced: z.boolean(),
        }),
        result: z.strictObject({ connection: connection.nullable(), cleanup }),
      },
    ),
    'core.integration.accountProxy.desktop.setAccountDisabled':
      defineCanopyInstruction({
        ...instruction,
        params: z.strictObject({ ...account, disabled: z.boolean() }),
        result: z.discriminatedUnion('ok', [
          denied,
          z.strictObject({
            ok: z.literal(true),
            connection,
            method: z.literal('PATCH'),
            path: z.literal('/credentials/status'),
            authIndex,
            disabled: z.boolean(),
          }),
        ]),
      }),
    'core.integration.accountProxy.desktop.removeAccount':
      defineCanopyInstruction({
        ...instruction,
        params: z.strictObject(account),
        result: z.discriminatedUnion('ok', [
          denied,
          z.strictObject({
            ok: z.literal(true),
            connection,
            method: z.literal('DELETE'),
            path: z.literal('/credentials'),
            authIndex,
          }),
        ]),
      }),
    'core.integration.accountProxy.desktop.setRoutingStrategy':
      defineCanopyInstruction({
        ...instruction,
        params: z.strictObject({ ...write, strategy }),
        result: z.discriminatedUnion('ok', [
          denied,
          z.strictObject({
            ok: z.literal(true),
            connection,
            method: z.literal('PUT'),
            path: z.literal('/config/routing/strategy'),
            strategy,
            persistLocally: z.boolean(),
          }),
        ]),
      }),
    'core.integration.accountProxy.desktop.setUpLocal': defineCanopyInstruction(
      {
        ...instruction,
        params: z.strictObject({ ...write, supported: z.boolean() }),
        result: z.discriminatedUnion('ok', [
          z.strictObject({
            ok: z.literal(false),
            code: z.enum(['unexpected', 'local-unsupported']),
          }),
          z.strictObject({
            ok: z.literal(true),
            current: connection.nullable(),
            createId: connectionId.nullable(),
            replace: z.boolean(),
          }),
        ]),
      },
    ),
    'core.integration.accountProxy.desktop.controlLocal':
      defineCanopyInstruction({
        ...instruction,
        params: z.strictObject({
          ...write,
          action: z.enum(['start', 'stop', 'restart']),
        }),
        result: z.strictObject({
          connection: connection.nullable(),
          stop: z.enum(['user-stop', 'restart']).nullable(),
          start: z.boolean(),
        }),
      }),
    'core.integration.accountProxy.desktop.setChatPin': defineCanopyInstruction(
      {
        ...instruction,
        params: pinChange,
        result: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('automatic') }),
          z.strictObject({ kind: z.literal('direct') }),
          z.strictObject({ kind: z.literal('pin'), authIndex }),
          z.strictObject({
            kind: z.literal('refuse'),
            reason: z.union([
              blocker,
              z.enum(['off', 'direct-blocked', 'capacity']),
            ]),
          }),
        ]),
      },
    ),
  });
