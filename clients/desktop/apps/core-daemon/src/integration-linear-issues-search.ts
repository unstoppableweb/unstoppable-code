import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { CORE_INTEGRATION_LINEAR_CREDENTIAL_PRESENCE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  createCoreIntegrationLinearIssuesSearchModule,
  resolveLinearApiEndpoint,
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

/**
 * CAN-9905: serves `core.integration.linear.issues.search` over the daemon's
 * Linear vault family; CAN-10582 adds the saved-token check beside it, and
 * CAN-10593 the presence read.
 */
export const CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_OPERATIONS: readonly string[] =
  [
    'core.integration.linear.issues.search',
    'core.integration.linear.credential.check',
    'core.integration.linear.credential.presence',
  ];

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

/**
 * CAN-9907 L0: the same egress checks for the daemon's other Linear reads
 * (the reference previews behind `core.integration.resource.*`).
 */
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

export function createDaemonLinearIssuesSearch(options: {
  readonly dataRoot: string;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly linearCredentials: Pick<VaultFamilyAuthority, 'resolve'>;
  /**
   * Reads the desktop's legacy `linear-token.enc` generation; null when no
   * legacy file exists. Used only when the vault mirror reads `absent` so an
   * unseeded mirror tells the desktop route to seed once instead of reporting
   * disconnected. Null under owned custody (CAN-10593): the vault is the
   * key's only authority, so `absent` means not connected, and a cleared key
   * never reads as stale while its legacy file waits for deletion.
   */
  readonly legacyGeneration: (() => Promise<string | null>) | null;
  readonly send?: typeof fetch;
  readonly endpoint?: string | null;
  readonly timeoutMs?: number;
}): RuntimeModule {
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
      if (options.legacyGeneration === null) return { kind: 'absent' };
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

  return createCoreIntegrationLinearIssuesSearchModule({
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
  });
}

/**
 * CAN-10593: `core.integration.linear.credential.presence`, whether the
 * Linear family holds a usable copy, read through its authority without the
 * material. Under mirror custody the copy can lag main's file; the desktop
 * asks only once the token is in owned custody, and trusts only an answer
 * echoing `custody: 'owned'`, which only an owned row gives.
 */
export function createDaemonLinearCredentialPresence(options: {
  readonly linearCredentials: VaultFamilyPresenceSource;
  /** Whether the Linear kind's active row is owned custody. */
  readonly owned: boolean;
}): RuntimeModule {
  const { owned } = options;
  return defineRuntimeModule({
    name: 'core.integration.linear.credential.presence',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_INTEGRATION_LINEAR_CREDENTIAL_PRESENCE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.linear.credential.presence': async () => {
          const state = await options.linearCredentials.presence();
          return owned ? { state, custody: 'owned' as const } : { state };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
