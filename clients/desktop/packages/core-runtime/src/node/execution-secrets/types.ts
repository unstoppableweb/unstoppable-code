import type { ExecutionSecretBinding } from '@canopy/protocol/canopy-core';

export const EXECUTION_SECRET_OPERATIONS = [
  'worker.pipeline.execution.start',
  'worker.pipeline.execution.resume',
  'worker.pipeline.execution.retry',
  'worker.pipeline.matrixJob.retry',
  'worker.script.execute',
  'worker.catalog.materialize',
  'agent.secret.use',
  'agent.secret.ambient',
] as const;
export type ExecutionSecretOperation =
  (typeof EXECUTION_SECRET_OPERATIONS)[number];

export interface ExecutionSecretAudience {
  readonly operation: ExecutionSecretOperation;
  readonly key: string;
}

export interface ExecutionSecretRedeemRequest {
  readonly audience: ExecutionSecretAudience;
  readonly bindings: readonly ExecutionSecretBinding[];
}

export interface RedeemedExecutionSecrets {
  readonly env: Readonly<Record<string, string>>;
}
export const NO_EXECUTION_SECRETS: RedeemedExecutionSecrets = Object.freeze({
  env: Object.freeze({}),
});

export interface ExecutionSecretSource {
  redeem(
    request: ExecutionSecretRedeemRequest,
    signal: AbortSignal,
  ): Promise<RedeemedExecutionSecrets>;
}

export type ExecutionSecretRead =
  | { readonly status: 'ok'; readonly value: string }
  | { readonly status: 'missing' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'notGranted' };

export interface ExecutionSecretReader {
  read(
    bindings: readonly ExecutionSecretBinding[],
    signal: AbortSignal,
  ): Promise<readonly ExecutionSecretRead[]>;
}

export interface ExecutionSecretGrantHandle {
  revoke(): void;
}

export interface ExecutionSecretStager {
  stage(
    audience: ExecutionSecretAudience,
    bindings: readonly ExecutionSecretBinding[],
  ): ExecutionSecretGrantHandle;
}
