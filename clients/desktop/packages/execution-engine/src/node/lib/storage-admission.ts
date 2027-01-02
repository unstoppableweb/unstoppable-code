import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type GuardedStorageNamespace,
  type StorageWriterPrincipal,
} from '@canopy/core-runtime/storage';

export interface StorageAdmissionTarget {
  namespace: GuardedStorageNamespace;
  writer: StorageWriterPrincipal;
}

export class StorageAdmissionError extends Error {
  public constructor(targets: readonly StorageAdmissionTarget[]) {
    const names = targets.map((t) => `${t.namespace} by ${t.writer}`);
    super(`Storage write not admitted at operation entry: ${names.join(', ')}`);
    this.name = 'StorageAdmissionError';
  }
}

interface AdmissionScope {
  readonly targets: readonly StorageAdmissionTarget[];
  readonly keys: ReadonlySet<string>;
  readonly parent: AdmissionScope | undefined;
  active: boolean;
}

const scopes = new AsyncLocalStorage<AdmissionScope>();
const holds = new Map<GuardedStorageNamespace, number>();
const changing = new Set<GuardedStorageNamespace>();
let wakeWaiters: Array<() => void> = [];
export interface StorageAuthorityAdmission {
  run<T>(operation: () => Promise<T>): Promise<T>;
  close(): void;
}

interface AuthorityScope {
  readonly namespaces: ReadonlySet<GuardedStorageNamespace>;
  readonly releaseAdmissions: Set<() => void>;
  active: boolean;
}
const authorities = new AsyncLocalStorage<AuthorityScope>();

export function createStorageAuthorityAdmission(
  namespaces: readonly GuardedStorageNamespace[],
): StorageAuthorityAdmission {
  const scope: AuthorityScope = {
    namespaces: new Set(namespaces),
    releaseAdmissions: new Set(),
    active: true,
  };
  return {
    run: (operation) => {
      if (!scope.active)
        return Promise.reject(new Error('Authority admission retired'));
      return authorities.run(scope, operation);
    },
    close: () => {
      scope.active = false;
      for (const release of scope.releaseAdmissions) release();
    },
  };
}

export async function withStorageAuthorityAdmission<T>(
  namespaces: readonly GuardedStorageNamespace[],
  operation: () => Promise<T>,
): Promise<T> {
  const inherited = authorities.getStore();
  if (
    inherited &&
    namespaces.every((namespace) => inherited.namespaces.has(namespace))
  ) {
    if (!inherited.active) throw new Error('Authority admission retired');
    return operation();
  }
  const admission = createStorageAuthorityAdmission(namespaces);
  try {
    return await admission.run(operation);
  } finally {
    admission.close();
  }
}

function authorityRouted(namespace: GuardedStorageNamespace): boolean {
  const scope = authorities.getStore();
  if (!scope?.namespaces.has(namespace)) return false;
  if (!scope.active) throw new Error('Authority admission retired');
  return true;
}

const keyOf = (target: StorageAdmissionTarget): string =>
  `${target.writer}:${target.namespace}`;

function covers(key: string): boolean {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (scope.active && scope.keys.has(key)) return true;
  }
  return false;
}

function inAdmittedOperation(): boolean {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (scope.active) return true;
  }
  return false;
}

function unadmitted(
  targets: readonly StorageAdmissionTarget[],
): StorageAdmissionTarget[] {
  return targets.filter((target) => !covers(keyOf(target)));
}

function reportUnadmitted(targets: readonly StorageAdmissionTarget[]): void {
  if (process.env.NODE_ENV === 'test') throw new StorageAdmissionError(targets);
}

function nextRelease(): Promise<void> {
  return new Promise((resolve) => wakeWaiters.push(resolve));
}

function wake(): void {
  const waiters = wakeWaiters;
  wakeWaiters = [];
  for (const resolve of waiters) resolve();
}

export function admitStorageWrite<T>(
  target: StorageAdmissionTarget,
  write: () => Promise<T>,
): Promise<T> {
  authorityRouted(target.namespace);
  const missing = unadmitted([target]);
  if (missing.length === 0) return write();
  reportUnadmitted(missing);
  return withStorageAdmission(missing, write);
}

export async function withStorageAdmission<T>(
  targets: readonly StorageAdmissionTarget[],
  operation: () => Promise<T>,
): Promise<T> {
  for (const target of targets) authorityRouted(target.namespace);
  const missing = unadmitted(targets);
  const parent = scopes.getStore();
  if (missing.length > 0 && inAdmittedOperation()) reportUnadmitted(missing);
  const unheld = new Set(missing.map((target) => target.namespace));
  while (Array.from(unheld).some((namespace) => changing.has(namespace))) {
    await nextRelease();
  }
  for (const target of targets) authorityRouted(target.namespace);
  const authority = authorities.getStore();
  const namespaces = Array.from(new Set(targets.map((t) => t.namespace)));
  for (const namespace of namespaces) {
    holds.set(namespace, (holds.get(namespace) ?? 0) + 1);
  }
  const scope: AdmissionScope = {
    targets,
    keys: new Set(targets.map(keyOf)),
    parent,
    active: true,
  };
  const release = (): void => {
    if (!scope.active) return;
    scope.active = false;
    authority?.releaseAdmissions.delete(release);
    for (const namespace of namespaces) {
      const remaining = (holds.get(namespace) ?? 1) - 1;
      if (remaining > 0) holds.set(namespace, remaining);
      else holds.delete(namespace);
    }
    wake();
  };
  if (
    authority &&
    namespaces.every((namespace) => authority.namespaces.has(namespace))
  )
    authority.releaseAdmissions.add(release);
  try {
    for (const { namespace, writer } of missing) {
      if (!authorityRouted(namespace))
        assertStorageWriteAllowed(
          namespace,
          writer,
          STORAGE_OWNERSHIP,
          hostOperatingSystem(),
        );
    }
    return await scopes.run(scope, operation);
  } finally {
    release();
  }
}

export function inheritStorageAdmission<T>(
  start: () => PromiseLike<T>,
): Promise<T> {
  const inherited = new Map<string, StorageAdmissionTarget>();
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (!scope.active) continue;
    for (const target of scope.targets) inherited.set(keyOf(target), target);
  }
  if (inherited.size === 0) return Promise.resolve(start());
  return withStorageAdmission(Array.from(inherited.values()), () =>
    Promise.resolve(start()),
  );
}

export function outsideStorageAdmission<T>(run: () => T): T {
  return authorities.exit(() => scopes.exit(run));
}

export async function withStorageOwnershipChange<T>(
  namespaces: readonly GuardedStorageNamespace[],
  change: () => T | Promise<T>,
): Promise<T> {
  if (inAdmittedOperation()) {
    throw new Error('An admitted operation cannot change storage ownership');
  }
  while (
    namespaces.some(
      (namespace) => changing.has(namespace) || holds.has(namespace),
    )
  ) {
    await nextRelease();
  }
  for (const namespace of namespaces) changing.add(namespace);
  try {
    return await change();
  } finally {
    for (const namespace of namespaces) changing.delete(namespace);
    wake();
  }
}
