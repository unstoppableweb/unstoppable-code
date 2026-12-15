import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  CORE_LOCAL_SANDBOX_INSTRUCTIONS,
  CORE_LOCAL_SANDBOX_QUERIES,
  LocalSandboxBackend,
} from '@canopy/protocol/canopy-core';

export interface DesktopLocalSandboxService {
  queries: CanopyDispatcherHandlerMap<typeof CORE_LOCAL_SANDBOX_QUERIES>;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_LOCAL_SANDBOX_INSTRUCTIONS
  >;
}

export interface DesktopLocalSandboxInstallation {
  service?: DesktopLocalSandboxService;
  backend?: LocalSandboxBackend;
}

export function createCoreLocalSandboxAdapter(
  platform: PlatformOperatingSystem | null,
  installation?: DesktopLocalSandboxInstallation,
): DesktopLocalSandboxService {
  const backendPlatform =
    platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : null;
  const installedService = (): DesktopLocalSandboxService => {
    if (
      backendPlatform === null ||
      installation?.backend?.platform !== backendPlatform ||
      !installation.service
    ) {
      throw canopyCapabilityUnavailableError(
        'Local sandbox is unavailable on this host.',
      );
    }
    return installation.service;
  };

  return {
    queries: {
      'core.localSandbox.environment.get': (params, context) =>
        installedService().queries['core.localSandbox.environment.get'](
          params,
          context,
        ),
      'core.localSandbox.binding.get': (params, context) =>
        installedService().queries['core.localSandbox.binding.get'](
          params,
          context,
        ),
      'core.localSandbox.status.get': (params, context) =>
        installedService().queries['core.localSandbox.status.get'](
          params,
          context,
        ),
      'core.localSandbox.protectedFileReview.list': (params, context) =>
        installedService().queries[
          'core.localSandbox.protectedFileReview.list'
        ](params, context),
      'core.localSandbox.grantRequest.list': (params, context) =>
        installedService().queries['core.localSandbox.grantRequest.list'](
          params,
          context,
        ),
    },
    instructions: {
      'core.localSandbox.protectedFileReview.resolve': (params, context) =>
        installedService().instructions[
          'core.localSandbox.protectedFileReview.resolve'
        ](params, context),
      'core.localSandbox.grantRequest.resolve': (params, context) =>
        installedService().instructions[
          'core.localSandbox.grantRequest.resolve'
        ](params, context),
    },
  };
}
