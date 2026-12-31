import type {
  CanopyJsonValue,
  CatalogSkillCustomSaveParams,
  CatalogSkillDiscoverResult,
  CatalogSkillRef,
  CatalogSkillRow,
} from '@canopy/protocol/canopy-core';

export type { CatalogSkillRef } from '@canopy/protocol/canopy-core';

export const CATALOG_CUSTOM_SKILL_SOURCE_ID = 'custom:app';

export type CatalogSkillCustomSaveRequest = Omit<
  CatalogSkillCustomSaveParams,
  '_meta'
>;

export interface CatalogSkillAbort {
  readonly signal: AbortSignal;
  readonly beforeCommit?: () => void;
}

export interface CoreSkillCatalogHost {
  list(): Promise<CatalogSkillRow[]>;
  read(ref: CatalogSkillRef): Promise<{
    frontmatter: Record<string, CanopyJsonValue>;
    body: string;
    truncated: boolean;
  }>;
  listFiles(
    ref: CatalogSkillRef,
  ): Promise<{ files: string[]; truncated: boolean }>;
  readFile(
    ref: CatalogSkillRef,
    filePath: string,
  ): Promise<{ content: string; truncated: boolean; binary: boolean }>;
  discover(source: string): Promise<CatalogSkillDiscoverResult>;
  install(
    request: {
      source: string;
      skillNames: readonly string[];
    },
    abort?: CatalogSkillAbort,
  ): Promise<{ sourceId: string; skillNames: string[] }>;
  update(ref: CatalogSkillRef, abort?: CatalogSkillAbort): Promise<void>;
  remove(
    ref: CatalogSkillRef,
    abort?: CatalogSkillAbort,
    admission?: string,
  ): Promise<void>;
  saveCustom(
    request: CatalogSkillCustomSaveRequest,
  ): Promise<{ skillName: string }>;
  checkUpdates(
    abort?: CatalogSkillAbort,
  ): Promise<
    { sourceId: string; skillName: string; updateAvailable: boolean }[]
  >;
}

export const CATALOG_SKILL_REFUSALS = [
  'skill-not-found',
  'skill-read-only',
  'skill-path-invalid',
  'skill-context-refused',
  'skill-invalid',
  'skill-name-taken',
  'skill-source-invalid',
  'skills-unavailable',
  'skill-discovery-failed',
  'skill-install-failed',
  'skill-update-failed',
  'skill-remove-failed',
  'skill-save-failed',
  'skill-update-check-failed',
] as const;
export type CatalogSkillRefusal = (typeof CATALOG_SKILL_REFUSALS)[number];

export class CatalogSkillRefusedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly refusal: CatalogSkillRefusal,
    cause?: unknown,
  ) {
    super(`Skill catalog refusal: ${refusal}.`);
    this.name = 'CatalogSkillRefusedError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
      });
  }
}
