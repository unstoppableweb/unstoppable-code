import type { Readable, Writable } from 'node:stream';

export type MarketplaceProviderName = 'claude' | 'codex';

export interface ProviderLaunchEnvironment {
  readonly GIT_LFS_SKIP_SMUDGE: '1';
}

export function parseProviderLaunchEnvironment(
  value: unknown,
): ProviderLaunchEnvironment {
  const proto: unknown =
    typeof value === 'object' && value !== null
      ? Object.getPrototypeOf(value)
      : undefined;
  const keys =
    proto === Object.prototype || proto === null
      ? Reflect.ownKeys(value as object)
      : undefined;
  if (
    keys?.length !== 1 ||
    keys[0] !== 'GIT_LFS_SKIP_SMUDGE' ||
    (value as Record<string, unknown>).GIT_LFS_SKIP_SMUDGE !== '1'
  )
    throw new TypeError('This launch environment is not allowed.');
  return { GIT_LFS_SKIP_SMUDGE: '1' };
}

export interface ProviderLaunchRequest {
  readonly provider: MarketplaceProviderName;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly environment?: ProviderLaunchEnvironment;
}

export interface ProviderProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface ProviderProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable;
  readonly exited: Promise<ProviderProcessExit>;
  kill(): void;
}

export interface ProviderLaunchPort {
  launch(request: ProviderLaunchRequest): Promise<ProviderProcess>;
}

export const PROVIDER_CLI_TIMEOUT_MS = 120_000;
export const PROVIDER_CLI_MAX_OUTPUT_BYTES = 1024 * 1024;
