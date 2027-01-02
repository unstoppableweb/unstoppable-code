import { BRAND } from '@canopy/brand/current';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  askableShellVariables,
  HOOK_SHELL_VARIABLES,
  hookShellVariables,
  pickShellVariables,
  TURN_SHELL_VARIABLES,
  type HookShellVariables,
} from '@canopy/core-runtime/node/agent/host-requests';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import type {
  WorkerAgentTurnShellVariables,
  WorkerAgentTurnShellVariablesRequest,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';

export function shellVariablesForDaemonHook(all: boolean): HookShellVariables {
  const shell = getEnhancedEnv({
    includeCanopySecrets: false,
    environment: false,
  });
  const windows = hostOperatingSystem() === 'win32';
  if (all)
    return hookShellVariables(shell, BRAND.environment.prefixes, windows);
  const { picked, unusable } = pickShellVariables(
    shell,
    HOOK_SHELL_VARIABLES,
    windows,
  );
  if (unusable.length > 0)
    logMainProcessWarn(
      `[hooks] a hook starts without ${unusable.join(', ')}: the value is too long or has a character that isn't allowed`,
    );
  return { variables: picked, leftOut: [] };
}

export function shellVariablesForDaemonTurn({
  mcpServerNames = [],
}: Pick<
  WorkerAgentTurnShellVariablesRequest,
  'mcpServerNames'
>): WorkerAgentTurnShellVariables {
  const shell = getEnhancedEnv({
    includeCanopySecrets: false,
    environment: false,
  });
  const windows = hostOperatingSystem() === 'win32';
  const listed = pickShellVariables(shell, TURN_SHELL_VARIABLES, windows);
  return {
    variables: listed.picked,
    forMcpServers: pickShellVariables(
      shell,
      askableShellVariables(mcpServerNames, BRAND.environment.prefixes),
      windows,
    ).picked,
    unusable: listed.unusable,
  };
}
