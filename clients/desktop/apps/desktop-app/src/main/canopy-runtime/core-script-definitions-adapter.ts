import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import type { CoreScriptDefinitionChangeResult } from '@canopy/protocol/canopy-core';
import {
  createCoreScriptDefinitionHandlers,
  type CoreScriptDefinitionHandlers,
  type CoreScriptDefinitionsHost,
} from '@canopy/core-runtime/node/script/core-script-definitions';
import { isDaemonRoutableCaller } from './daemon-routable-caller';

let loadedHost: CoreScriptDefinitionsHost | undefined;
let loadingHost: Promise<CoreScriptDefinitionsHost> | undefined;
function loadHost(): Promise<CoreScriptDefinitionsHost> {
  loadingHost ??= import('../lib/script-definition-host').then((module) => {
    loadedHost = module.desktopScriptDefinitionsHost;
    return loadedHost;
  });
  return loadingHost;
}

export const desktopScriptDefinitionsHost: CoreScriptDefinitionsHost = {
  resolve: async (target) => (await loadHost()).resolve(target),
  readLocal: async (target) => (await loadHost()).readLocal(target),
  localRevision: async (target) => (await loadHost()).localRevision(target),
  inspect: async (target, name) => (await loadHost()).inspect(target, name),
  change: async (input) => (await loadHost()).change(input),
  errorCode: (error) => loadedHost?.errorCode(error),
};

function scriptKeyReusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.script.idempotencyKeyReused',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function requiredKey(context: CanopyHandlerContext): string {
  const key = context.metadata.idempotencyKey;
  if (!key) throw new Error('An idempotency key is required.');
  return key;
}

export function createCoreScriptDefinitionsAdapter(
  host: CoreScriptDefinitionsHost = desktopScriptDefinitionsHost,
): CoreScriptDefinitionHandlers {
  const handlers = createCoreScriptDefinitionHandlers(host);
  const upserts = new KeyedOutcomes<CoreScriptDefinitionChangeResult>({
    reusedError: scriptKeyReusedError,
    forget: (): boolean => true,
  });
  const deletes = new KeyedOutcomes<CoreScriptDefinitionChangeResult>({
    reusedError: scriptKeyReusedError,
    forget: (): boolean => true,
  });
  return {
    ...handlers,
    queries: {
      'core.script.definition.list': async (params, context) => {
        const route = await import('../lib/daemon-script-definition-route');
        return route.readScriptDefinitionsInDaemon(
          'list',
          isDaemonRoutableCaller(context.caller) &&
            route.selectDaemonScriptDefinitionRead(),
          (session) =>
            session.query('core.script.definition.list', params, {
              signal: context.signal,
            }),
          async () =>
            handlers.queries['core.script.definition.list'](params, context),
        );
      },
      'core.script.definition.get': async (params, context) => {
        const route = await import('../lib/daemon-script-definition-route');
        return route.readScriptDefinitionsInDaemon(
          'get',
          isDaemonRoutableCaller(context.caller) &&
            route.selectDaemonScriptDefinitionRead(),
          (session) =>
            session.query('core.script.definition.get', params, {
              signal: context.signal,
            }),
          async () =>
            handlers.queries['core.script.definition.get'](params, context),
        );
      },
    },
    instructions: {
      'core.script.definition.upsert': (params, context) =>
        upserts.run(context, params, async () => {
          const route = await import('../lib/daemon-script-definition-route');
          return route.writeScriptDefinitionInDaemon(
            'upsert',
            isDaemonRoutableCaller(context.caller) &&
              route.selectDaemonScriptDefinitionWrite(),
            (session) =>
              session.instruction('core.script.definition.upsert', params, {
                metadata: {
                  idempotencyKey: route.forwardedDefinitionKey(
                    'core.script.definition.upsert',
                    params.target,
                    context.caller.principalId,
                    requiredKey(context),
                  ),
                },
                signal: context.signal,
              }),
            async () =>
              handlers.instructions['core.script.definition.upsert'](
                params,
                context,
              ),
            params.target.workspaceId,
          );
        }),
      'core.script.definition.delete': (params, context) =>
        deletes.run(context, params, async () => {
          const route = await import('../lib/daemon-script-definition-route');
          return route.writeScriptDefinitionInDaemon(
            'delete',
            isDaemonRoutableCaller(context.caller) &&
              route.selectDaemonScriptDefinitionWrite(),
            (session) =>
              session.instruction('core.script.definition.delete', params, {
                metadata: {
                  idempotencyKey: route.forwardedDefinitionKey(
                    'core.script.definition.delete',
                    params.target,
                    context.caller.principalId,
                    requiredKey(context),
                  ),
                },
                signal: context.signal,
              }),
            async () =>
              handlers.instructions['core.script.definition.delete'](
                params,
                context,
              ),
            params.target.workspaceId,
          );
        }),
    },
  };
}
