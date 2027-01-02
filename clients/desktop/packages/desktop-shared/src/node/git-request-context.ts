import { AsyncLocalStorage } from 'node:async_hooks';
import type { GitRequestSource } from '../types';

export interface GitRequestContext {
  source: GitRequestSource;
  requestId: string;
}

const gitRequestStorage = new AsyncLocalStorage<GitRequestContext>();

export function runWithGitRequestContext<T>(
  context: GitRequestContext,
  callback: () => T,
): T {
  return gitRequestStorage.run(context, callback);
}

export function getGitRequestContext(): GitRequestContext | undefined {
  return gitRequestStorage.getStore();
}

export function withGitRequestContextEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const context = getGitRequestContext();
  if (!context) return env;
  return {
    ...env,
    CANOPY_GIT_REQUEST_SOURCE: context.source,
    CANOPY_GIT_REQUEST_ID: context.requestId,
  };
}
