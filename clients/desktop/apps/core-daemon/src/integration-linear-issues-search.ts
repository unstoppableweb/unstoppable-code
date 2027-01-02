import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  legacySecretNeedsAppMessage,
  type CoreIntegrationLinearCredentialPresenceResult,
} from '@canopy/protocol/canopy-core';
import {
  resolveLinearApiEndpoint,
  type CoreIntegrationLinearIssuesSearchOptions,
  type LinearTokenResolution,
} from '@canopy/core-runtime/node/linear';
import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type VaultFamilyAuthority,
  type VaultFamilyPresenceSource,
} from '@canopy/core-runtime/node/vault';
import type { DaemonEgressPolicy } from './egress-policy';

declare const __CANOPY_E2E__: boolean | undefined;
declare const __CANOPY_LINEAR_API_BASE_URL__: string | undefined;

const normalizeHost = (host: string): string =>
  host
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[(.*)\]$/, '$1');

function isHostBlockedByAllowlistText(rawText: string, host: string): boolean {
  const raw: unknown = JSON.parse(rawText);
  const list: unknown =
    typeof raw === 'object' && raw !== null
      ? Reflect.get(raw, 'allowedHosts')
      : undefined;
  return (
    !Array.isArray(list) ||
    !list.some(
      (entry) =>
        typeof entry === 'string' &&
        !/[*/:@\s]/.test(entry.trim()) &&
        normalizeHost(entry) === host,
    )
  );
}

function resolveEgressHost(
  endpoint: string,
  egressPolicy: DaemonEgressPolicy,
):
  | { readonly kind: 'allow' }
  | { readonly kind: 'block' }
  | { readonly kind: 'check'; readonly host: string } {
  if (egressPolicy.profile === 'default') return { kind: 'allow' };
  try {
    const host = normalizeHost(new URL(endpoint).hostname);
    if (!host) return { kind: 'block' };
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1')
      return { kind: 'allow' };
    return { kind: 'check', host };
  } catch {
    return { kind: 'block' };
  }
}

async function isBlockedByEgress(
  endpoint: string,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): Promise<boolean> {
  const resolved = resolveEgressHost(endpoint, egressPolicy);
  if (resolved.kind === 'allow') return false;
  if (resolved.kind === 'block') return true;
  try {
    return isHostBlockedByAllowlistText(
      await readFile(join(dataRoot, 'local-only.json'), 'utf8'),
      resolved.host,
    );
  } catch {
    return true;
  }
}

function isBlockedByEgressSync(
  endpoint: string,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): boolean {
  const resolved = resolveEgressHost(endpoint, egressPolicy);
  if (resolved.kind === 'allow') return false;
  if (resolved.kind === 'block') return true;
  try {
    return isHostBlockedByAllowlistText(
      readFileSync(join(dataRoot, 'local-only.json'), 'utf8'),
      resolved.host,
    );
  } catch {
    return true;
  }
}

export function daemonLinearEgressGuards(
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): {
  readonly isBlockedByEgress: (endpoint: string) => Promise<boolean>;
  readonly isBlockedByEgressSync: (endpoint: string) => boolean;
} {
  return {
    isBlockedByEgress: (endpoint) =>
      isBlockedByEgress(endpoint, dataRoot, egressPolicy),
    isBlockedByEgressSync: (endpoint) =>
      isBlockedByEgressSync(endpoint, dataRoot, egressPolicy),
  };
}

export function resolveDaemonLinearSearchEndpoint(options?: {
  readonly endpoint?: string | null;
  readonly isE2e?: boolean;
  readonly envBaseUrl?: string;
  readonly bundledBaseUrl?: string;
}): string | null {
  const envBaseUrl =
    options?.envBaseUrl ??
    (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_LINEAR_API_BASE_URL
      : undefined);
  const bundledBaseUrl =
    options?.bundledBaseUrl ??
    (typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    typeof __CANOPY_LINEAR_API_BASE_URL__ === 'string'
      ? __CANOPY_LINEAR_API_BASE_URL__
      : undefined);
  return resolveLinearApiEndpoint({
    ...(options?.endpoint !== undefined
      ? { explicitEndpoint: options.endpoint }
      : {}),
    isE2e:
      options?.isE2e ??
      (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__),
    envBaseUrl,
    bundledBaseUrl,
  });
}

export interface DaemonLinearIssuesSearchSource {
  readonly dataRoot: string;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly linearCredentials: Pick<VaultFamilyAuthority, 'resolve'>;
  readonly legacyGeneration: (() => Promise<string | null>) | null;
  readonly needsApp?: () => Promise<boolean>;
  readonly send?: typeof fetch;
  readonly endpoint?: string | null;
  readonly timeoutMs?: number;
}

export function createDaemonLinearIssuesSearchOptions(
  options: DaemonLinearIssuesSearchSource,
): CoreIntegrationLinearIssuesSearchOptions {
  const endpoint = resolveDaemonLinearSearchEndpoint({
    endpoint: options.endpoint,
  });

  async function resolveToken(): Promise<LinearTokenResolution> {
    const resolved = await options.linearCredentials.resolve(
      VAULT_FAMILY_EXECUTION_PURPOSE,
    );
    if (resolved.kind === 'available') {
      return {
        kind: 'ok',
        material: resolved.material,
        admit: (use) => resolved.admit(use),
      };
    }
    if (resolved.kind === 'absent') {
      if (options.legacyGeneration === null)
        return (await options.needsApp?.()) === true
          ? {
              kind: 'stale',
              message: legacySecretNeedsAppMessage('linear-token'),
            }
          : { kind: 'absent' };
      if (resolved.reason === 'stale') return { kind: 'stale' };
      try {
        const legacy = await options.legacyGeneration();
        if (legacy !== null) return { kind: 'stale' };
      } catch {
        return { kind: 'blocked' };
      }
      return { kind: 'absent' };
    }
    return { kind: 'blocked' };
  }

  return {
    resolveToken,
    isBlockedByEgress: (target) =>
      isBlockedByEgress(target, options.dataRoot, options.egressPolicy),
    isBlockedByEgressSync: (target) =>
      isBlockedByEgressSync(target, options.dataRoot, options.egressPolicy),
    isGuardedEgress: options.egressPolicy.profile !== 'default',
    send: options.send ?? globalThis.fetch,
    endpoint,
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    logError: (failure) => {
      process.stderr.write(
        `[core-daemon] Failed to search Linear issues: operation=${failure.operation} status=${failure.status ?? 'null'} kind=${failure.kind}\n`,
      );
    },
  };
}

export interface DaemonLinearCredentialPresenceSource {
  readonly linearCredentials: VaultFamilyPresenceSource;
  readonly owned: boolean;
}

export async function readDaemonLinearCredentialPresence(
  options: DaemonLinearCredentialPresenceSource,
): Promise<CoreIntegrationLinearCredentialPresenceResult> {
  const state = await options.linearCredentials.presence();
  return options.owned ? { state, custody: 'owned' } : { state };
}
