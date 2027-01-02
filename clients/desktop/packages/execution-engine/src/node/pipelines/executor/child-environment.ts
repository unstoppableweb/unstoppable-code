import { cascadeEnv } from './execution-context';
import type { RunStepOptions } from './step-runner';

type ParentStep = Pick<RunStepOptions, 'env' | 'secretEnv' | 'step'> & {
  readonly runtime: Pick<RunStepOptions['runtime'], 'withoutApp'>;
};

const SECRETS_NEED_APP =
  "A workflow with secret values can't start another workflow without the desktop app. Open the desktop app, then run the workflow again.";

export function refuseChildOfSecretRun({
  runtime,
  secretEnv = {},
}: Omit<ParentStep, 'env' | 'step'>): void {
  if (runtime.withoutApp && Object.keys(secretEnv).length > 0)
    throw new Error(SECRETS_NEED_APP);
}

export function childEnvironment(
  { env, secretEnv, step, runtime }: ParentStep,
  admitted: Readonly<Record<string, string>> = {},
): Pick<RunStepOptions, 'env' | 'secretEnv'> {
  return runtime.withoutApp
    ? { env: cascadeEnv(admitted, step.env) }
    : { env, secretEnv };
}
