import { createAccountProxyPinStore } from './pin-state';
export { readChatUsesOwnClaudeLogin } from './pin-state';
import { randomUUID } from 'node:crypto';
import {
  ACCOUNT_PROXY_DESKTOP_QUERY_DEFINITIONS,
  ACCOUNT_PROXY_DESKTOP_INSTRUCTION_DEFINITIONS,
  accountProxySettings,
  type AccountProxyDesktopSettings,
  type AccountProxyPinCandidate,
} from '@canopy/protocol/canopy-core';
import {
  normalizeAccountProxyUrl,
  type PreferencesData,
} from '@canopy/protocol/preferences';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import type { CanopyHandlerContext } from '../../runtime/types';

function baseModelName(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/\([^)]*\)$/, '');
}

function pinBlocker(
  candidate: AccountProxyPinCandidate,
  model?: string,
): AccountProxyPinCandidate['routeBlocker'] {
  if (candidate.routeBlocker) return candidate.routeBlocker;
  if (candidate.disabled) return 'disabled';
  if (
    model &&
    candidate.models &&
    !candidate.models.some(
      (name) => baseModelName(name) === baseModelName(model),
    )
  )
    return 'model';
  return null;
}

function routedConnection(
  settings: AccountProxyDesktopSettings,
  harness: 'claude' | 'codex',
): string | null {
  return settings.optedIn &&
    (harness === 'claude' ? settings.routeClaude : settings.routeCodex)
    ? (settings.connection?.id ?? null)
    : null;
}

function management(
  settings: AccountProxyDesktopSettings,
  account?: { source: string | null; hasFile: boolean },
):
  | { ok: false; reason: 'disconnected' | 'server-only' }
  | {
      ok: true;
      connection: NonNullable<AccountProxyDesktopSettings['connection']>;
    } {
  if (!settings.optedIn || !settings.connection)
    return { ok: false, reason: 'disconnected' } as const;
  if (account && (account.source !== 'sign-in' || !account.hasFile))
    return { ok: false, reason: 'server-only' } as const;
  return { ok: true, connection: settings.connection } as const;
}

export function createAccountProxyDesktopModule(
  readPreferences: () => Promise<PreferencesData | undefined>,
  storage: { root: string; platform: string },
): RuntimeModule {
  const pins = createAccountProxyPinStore(storage.root, storage.platform);
  async function read(
    context: CanopyHandlerContext,
  ): Promise<AccountProxyDesktopSettings> {
    if (!isDesktopPeerCaller(context.caller))
      throw canopyPermissionDeniedError(
        'Only the launching desktop manages its account proxy.',
      );
    if (context.signal.aborted) throw canopyCancelledError();
    const prefs = await readPreferences();
    if (context.signal.aborted) throw canopyCancelledError();
    if (!prefs) throw canopyCapabilityUnavailableError();
    return accountProxySettings(prefs);
  }
  return defineRuntimeModule({
    name: 'core.integration.accountProxy.desktop',
    plane: 'core',
    definitions: {
      queries: ACCOUNT_PROXY_DESKTOP_QUERY_DEFINITIONS,
      instructions: ACCOUNT_PROXY_DESKTOP_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.accountProxy.desktop.status': async (
          params,
          context,
        ) => {
          const settings = await read(context);
          return {
            settings,
            refresh:
              params.refresh &&
              settings.optedIn &&
              settings.connection !== null,
            refreshUsage: params.refreshUsage,
          };
        },
        'core.integration.accountProxy.desktop.chatPin': async (
          params,
          context,
        ) => {
          const settings = await read(context);
          const enabled =
            params.connectionId !== null &&
            params.connectionId === routedConnection(settings, params.harness);
          return {
            enabled,
            options: enabled
              ? params.candidates.map((item) => ({
                  authIndex: item.authIndex,
                  blocker: pinBlocker(item, params.model),
                }))
              : [],
          };
        },
      },
      instructions: {
        'core.integration.accountProxy.desktop.pins.load': async (
          _params,
          context,
        ) => {
          await read(context);
          return pins.load(context.signal);
        },
        'core.integration.accountProxy.desktop.pins.save': async (
          params,
          context,
        ) => {
          await read(context);
          return pins.save(params, context.signal);
        },
        'core.integration.accountProxy.desktop.connect': async (
          params,
          context,
        ) => {
          const settings = await read(context);
          if (!settings.optedIn)
            return { ok: false, code: 'unexpected' } as const;
          const url = normalizeAccountProxyUrl(params.url);
          if (!url.ok) return url;
          if (!params.hasKey)
            return { ok: false, code: 'unauthorized' } as const;
          return {
            ok: true,
            connection: {
              id:
                settings.connection?.url === url.url
                  ? settings.connection.id
                  : randomUUID(),
              kind: 'server',
              url: url.url,
            },
          } as const;
        },
        'core.integration.accountProxy.desktop.disconnect': async (
          params,
          context,
        ) => {
          const { connection } = await read(context);
          return {
            connection,
            cleanup:
              connection?.kind === 'local'
                ? 'stop'
                : connection && !params.rejected && !params.fenced
                  ? 'revoke'
                  : 'none',
          } as const;
        },
        'core.integration.accountProxy.desktop.setUpLocal': async (
          params,
          context,
        ) => {
          const { optedIn, connection } = await read(context);
          if (!optedIn) return { ok: false, code: 'unexpected' } as const;
          if (!params.supported)
            return { ok: false, code: 'local-unsupported' } as const;
          return {
            ok: true,
            current: connection,
            createId: connection?.kind === 'local' ? null : randomUUID(),
            replace: connection !== null && connection.kind !== 'local',
          } as const;
        },
        'core.integration.accountProxy.desktop.controlLocal': async (
          params,
          context,
        ) => {
          const { optedIn, connection } = await read(context);
          if (!optedIn || connection?.kind !== 'local')
            return { connection: null, start: false, stop: null };
          return {
            connection,
            start: params.action !== 'stop',
            stop:
              params.action === 'start'
                ? null
                : params.action === 'stop'
                  ? 'user-stop'
                  : 'restart',
          } as const;
        },
        'core.integration.accountProxy.desktop.setAccountDisabled': async (
          params,
          context,
        ) => {
          const target = management(await read(context), params);
          return target.ok
            ? ({
                ...target,
                method: 'PATCH',
                path: '/credentials/status',
                authIndex: params.authIndex,
                disabled: params.disabled,
              } as const)
            : target;
        },
        'core.integration.accountProxy.desktop.removeAccount': async (
          params,
          context,
        ) => {
          const target = management(await read(context), params);
          return target.ok
            ? ({
                ...target,
                method: 'DELETE',
                path: '/credentials',
                authIndex: params.authIndex,
              } as const)
            : target;
        },
        'core.integration.accountProxy.desktop.setRoutingStrategy': async (
          params,
          context,
        ) => {
          const target = management(await read(context));
          return target.ok
            ? ({
                ...target,
                method: 'PUT',
                path: '/config/routing/strategy',
                strategy: params.strategy,
                persistLocally: target.connection.kind === 'local',
              } as const)
            : target;
        },
        'core.integration.accountProxy.desktop.setChatPin': async (
          params,
          context,
        ) => {
          const settings = await read(context);
          const choice = params.choice;
          if (choice.kind === 'automatic')
            return { kind: 'automatic' } as const;
          const id = routedConnection(settings, params.harness);
          if (!id || (choice.kind === 'pin' && choice.connectionId !== id))
            return { kind: 'refuse', reason: 'off' } as const;
          if (choice.kind === 'direct') {
            if (params.harness !== 'claude' || choice.blocked)
              return { kind: 'refuse', reason: 'direct-blocked' } as const;
            if (choice.atCapacity)
              return { kind: 'refuse', reason: 'capacity' } as const;
            return { kind: 'direct' } as const;
          }
          const reason = pinBlocker(choice.candidate, params.model);
          return reason
            ? ({ kind: 'refuse', reason } as const)
            : ({ kind: 'pin', authIndex: choice.candidate.authIndex } as const);
        },
      },
      streams: {},
    },
  });
}
