import { AsyncLocalStorage } from 'node:async_hooks';

interface CloudWriteScope {
  writeSent: boolean;
  readonly parent: CloudWriteScope | undefined;
}

const scopes = new AsyncLocalStorage<CloudWriteScope>();

export function trackCloudWrites<T>(task: () => Promise<T>): {
  result: Promise<T>;
  writeSent: () => boolean;
} {
  const scope: CloudWriteScope = {
    writeSent: false,
    parent: scopes.getStore(),
  };
  return {
    result: scopes.run(scope, async () => task()),
    writeSent: () => scope.writeSent,
  };
}

export function noteCloudWriteSent(): void {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    scope.writeSent = true;
  }
}
