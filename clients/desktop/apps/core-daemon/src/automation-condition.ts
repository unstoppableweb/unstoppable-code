import type { RunIfCommandProcess } from '@canopy/core-runtime/node/automation/if-command';
import type { ScriptExecutionWorker } from '@canopy/core-runtime/node/script/execution';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import { hasSensitiveEnvSuffix } from '@canopy/core-runtime/user-environment';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { confinedDirectory } from './pipeline-launch-roots';

type Environment = Readonly<Record<string, string>>;

export interface DaemonConditionRunPlace {
  readonly cwd: string;
  readonly env: Environment;
}

export type DaemonConditionPlace = (
  given: { readonly process: Environment; readonly step: Environment },
  signal: AbortSignal,
) => Promise<DaemonConditionRunPlace | null>;

export function daemonConditionPlace(options: {
  readonly dataRoot: string;
  readonly userEnvironment: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'resolve' | 'secretBindings'
  >;
  readonly githubTokenStored: () => Promise<boolean>;
}): DaemonConditionPlace {
  return async (given, signal) => {
    if (Object.keys(given.process).some(hasSensitiveEnvSuffix)) return null;
    try {
      await options.userEnvironment.prime(signal);
      const request = { runtime: 'canopy' } as const;
      if (
        options.userEnvironment.secretBindings(request).length > 0 ||
        (await options.githubTokenStored())
      )
        return null;
      const values = options.userEnvironment.resolve(request).publicApplied;
      if (
        Object.entries(values).some(
          ([name, value]) => given.step[name] !== value,
        )
      )
        return null;
      const cwd = await confinedDirectory(options.dataRoot, [
        'app-workspaces',
        APP_ADVISOR_PROJECT_ID,
        'home',
      ]);
      return cwd === null
        ? null
        : { cwd, env: { ...given.process, ...values } };
    } catch {
      signal.throwIfAborted();
      return null;
    }
  };
}

export function daemonConditionProcess(
  worker: Pick<ScriptExecutionWorker, 'runProcess'>,
  { cwd, env }: DaemonConditionRunPlace,
): RunIfCommandProcess {
  return async ({ command, signal, onData }) => {
    if (signal.aborted) return { exitCode: null, output: '', failure: null };
    const { exitCode, output, failure } = await worker.runProcess({
      script: command,
      cwd,
      env: { ...env },
      shellStartup: 'login',
      timeoutMs: null,
      signal,
      onData,
    });
    return { exitCode, output, failure };
  };
}
