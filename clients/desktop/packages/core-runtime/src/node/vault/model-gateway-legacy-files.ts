import { readFile } from 'node:fs/promises';
import { localGatewayConfigSchema } from '@canopy/protocol/canopy-core';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { LegacyCredentialDeletion } from './legacy-credential-deletion';
import { legacyPatCiphertextGeneration } from './legacy-pat-generation';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

export interface LegacyModelGatewayAccountRecord {
  readonly accountId: string;
  readonly organizationId: string;
  readonly encryptedApiKeyBase64: string;
  readonly baseUrlAtSave: string;
  readonly updatedAt: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
  readonly gatewayId?: string;
}

export function isLegacyModelGatewayAccountRecord(
  value: unknown,
): value is LegacyModelGatewayAccountRecord {
  return (
    isRecord(value) &&
    typeof value.accountId === 'string' &&
    typeof value.organizationId === 'string' &&
    typeof value.encryptedApiKeyBase64 === 'string' &&
    typeof value.baseUrlAtSave === 'string' &&
    typeof value.updatedAt === 'string' &&
    optionalString(value.lastValidatedAt) &&
    (value.validated === undefined || typeof value.validated === 'boolean') &&
    optionalString(value.lastError) &&
    optionalString(value.gatewayId)
  );
}

const isStringRecord = (value: unknown): boolean =>
  isRecord(value) &&
  Object.values(value).every((entry) => typeof entry === 'string');

function isLegacyLocalModelGatewayFile(
  value: unknown,
): value is { readonly organizationId: string } {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.organizationId === 'string' &&
    (value.credentials === undefined || isRecord(value.credentials)) &&
    (value.conflictNotices === undefined ||
      isStringRecord(value.conflictNotices)) &&
    (value.keptAccountGateway === undefined ||
      isStringRecord(value.keptAccountGateway))
  );
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return undefined;
  }
}

export function legacyModelGatewayFileReadInFull(bytes: Uint8Array): boolean {
  const parsed = parseJson(bytes);
  return (
    isRecord(parsed) &&
    parsed.version === 2 &&
    isRecord(parsed.records) &&
    Object.values(parsed.records).every(isLegacyModelGatewayAccountRecord)
  );
}

export function legacyLocalModelGatewayFileReadInFull(
  bytes: Uint8Array,
): boolean {
  const file = parseJson(bytes);
  return (
    isLegacyLocalModelGatewayFile(file) &&
    normalizeUuid(file.organizationId) !== null &&
    (!('config' in file) ||
      file.config === undefined ||
      localGatewayConfigSchema.safeParse(file.config).success)
  );
}

export function legacyDeviceConfigOnlyMode(bytes: Uint8Array): boolean | null {
  const file = parseJson(bytes);
  if (
    !isLegacyLocalModelGatewayFile(file) ||
    normalizeUuid(file.organizationId) === null ||
    !('config' in file)
  )
    return null;
  const config: unknown = file.config;
  if (
    config === undefined ||
    localGatewayConfigSchema.safeParse(config).success
  )
    return null;
  if (
    !isRecord(config) ||
    typeof config.enabled !== 'boolean' ||
    typeof config.onlyThisGateway !== 'boolean'
  )
    return true;
  return config.enabled && config.onlyThisGateway;
}

export async function readImportedLegacyDeviceConfigOnlyMode(options: {
  readonly paths: readonly string[];
  readonly importedFrom: (generation: string) => Promise<boolean>;
  readonly readFile?: (path: string) => Promise<Uint8Array>;
}): Promise<boolean | null> {
  const read = options.readFile ?? readFile;
  for (const path of options.paths) {
    let bytes: Uint8Array;
    try {
      bytes = await read(path);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    const verdict = legacyDeviceConfigOnlyMode(bytes);
    if (verdict === null) return null;
    return (await options.importedFrom(legacyPatCiphertextGeneration(bytes)))
      ? verdict
      : null;
  }
  return null;
}

export type ModelGatewayLegacyCleanupStep = 'import' | 'supersede';

export interface ModelGatewayLegacyCleanupOptions {
  readonly paths: readonly string[];
  readonly classify: (bytes: Uint8Array) => boolean;
  readonly deletion: LegacyCredentialDeletion;
  readonly importedFrom: (generation: string) => Promise<boolean>;
  readonly warn: (step: ModelGatewayLegacyCleanupStep, outcome: string) => void;
  readonly readFile?: (path: string) => Promise<Uint8Array>;
}

export interface ModelGatewayLegacyCleanup {
  afterImport(generation: string): Promise<void>;
  afterCommittedPut(): Promise<void>;
  idle(): Promise<void>;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export function createModelGatewayLegacyCleanup(
  options: ModelGatewayLegacyCleanupOptions,
): ModelGatewayLegacyCleanup {
  const read = options.readFile ?? readFile;
  let tail: Promise<void> = Promise.resolve();
  let keptWarned = false;

  function report(step: ModelGatewayLegacyCleanupStep, outcome: string): void {
    try {
      options.warn(step, outcome);
    } catch {}
  }

  async function readInFull(): Promise<string | null | false> {
    for (const path of options.paths) {
      let bytes: Uint8Array;
      try {
        bytes = await read(path);
      } catch (error) {
        if (isMissing(error)) continue;
        return false;
      }
      return options.classify(bytes)
        ? legacyPatCiphertextGeneration(bytes)
        : false;
    }
    return null;
  }

  async function run(
    step: ModelGatewayLegacyCleanupStep,
    generation?: string,
  ): Promise<void> {
    if (
      generation !== undefined &&
      !(await options.importedFrom(generation).catch(() => false))
    )
      return;
    const classified = await readInFull();
    if (classified === false) {
      if (!keptWarned) report(step, 'kept');
      keptWarned = true;
      return;
    }
    const removed = await options.deletion.remove(
      generation === undefined
        ? { kind: 'supersede', generation: classified }
        : { kind: 'import', generation },
    );
    if (removed.kind !== 'completed' && removed.kind !== 'absent')
      report(step, removed.kind);
  }

  function enqueue(
    step: ModelGatewayLegacyCleanupStep,
    generation?: string,
  ): Promise<void> {
    const next = tail
      .then(() => run(step, generation))
      .catch(() => {
        report(step, 'threw');
      });
    tail = next;
    return next;
  }

  return {
    afterImport: (generation) => enqueue('import', generation),
    afterCommittedPut: () => enqueue('supersede'),
    async idle(): Promise<void> {
      let settled: Promise<void> | undefined;
      while (settled !== tail) {
        settled = tail;
        await settled;
      }
    },
  };
}
