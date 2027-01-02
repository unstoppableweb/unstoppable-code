import type {
  CreateSharedMultiRepoParams,
  PrepareSharedMultiRepoParams,
  PreparedSharedMultiRepo,
  SharedMultiRepoCreationStatus,
  OrgProjectCatalogSnapshot,
  OrgProjectSetupProgress,
} from '@canopy/protocol/org-projects';

export interface SharedMultiRepoClient {
  readonly resume?: (
    creationKey: string,
  ) => Promise<SharedMultiRepoCreationStatus>;
  readonly startSetup?: (
    organizationId: string,
    projectId: string,
  ) => Promise<OrgProjectSetupProgress>;
  readonly setupProgress?: (
    organizationId: string,
    projectId: string,
  ) => Promise<OrgProjectSetupProgress | null>;

  prepare(
    params: PrepareSharedMultiRepoParams,
  ): Promise<PreparedSharedMultiRepo>;
  create(
    params: CreateSharedMultiRepoParams,
  ): Promise<SharedMultiRepoCreationStatus>;
  getCreation(
    creationKey: string,
  ): Promise<SharedMultiRepoCreationStatus | null>;
  listCreations(this: void): Promise<readonly SharedMultiRepoCreationStatus[]>;
  catalog(organizationId: string): Promise<
    OrgProjectCatalogSnapshot & {
      readonly stale?: boolean;
      readonly error?: unknown;
    }
  >;
  cancelSetup(
    this: void,
    organizationId: string,
    projectId: string,
  ): Promise<void>;
}
