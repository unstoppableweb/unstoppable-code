import {
  createCoreSourceCompositionHandlers,
  type CoreSourceCompositionHandlers,
  type CoreSourceCompositionHost,
} from '@canopy/core-runtime/node/workspace/source-composition-commands';
import { daemonCompositionRefusalHandlers } from '../lib/daemon-workspace-composition-route';
import type { WorkerGitWriteDispatcher } from './worker-git-adapter';

export type LifecycleEffectDispatcher = () => WorkerGitWriteDispatcher;

let loadingHost:
  | Promise<
      (dispatcher: LifecycleEffectDispatcher) => CoreSourceCompositionHost
    >
  | undefined;
function loadHost(): Promise<
  (dispatcher: LifecycleEffectDispatcher) => CoreSourceCompositionHost
> {
  loadingHost ??= import('../lib/source-composition-host').then(
    (module) => module.createDesktopSourceCompositionHost,
  );
  return loadingHost;
}

function lazyHost(
  dispatcher: LifecycleEffectDispatcher,
): CoreSourceCompositionHost {
  const host = async (): Promise<CoreSourceCompositionHost> =>
    (await loadHost())(dispatcher);
  return {
    convertType: async (input, call) => (await host()).convertType(input, call),
    applySourceChanges: async (input, call) =>
      (await host()).applySourceChanges(input, call),
    promote: async (input, call) => (await host()).promote(input, call),
    renameBranch: async (input, call) =>
      (await host()).renameBranch(input, call),
  };
}

export function createCoreSourceCompositionAdapter(
  host: CoreSourceCompositionHost | undefined,
  dispatcher: LifecycleEffectDispatcher,
): { instructions: CoreSourceCompositionHandlers } {
  const instructions = createCoreSourceCompositionHandlers(
    host ?? lazyHost(dispatcher),
  );
  return {
    instructions: {
      ...instructions,
      ...daemonCompositionRefusalHandlers(instructions),
    },
  };
}
