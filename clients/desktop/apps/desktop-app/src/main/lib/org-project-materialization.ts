import type { CanopyCloudCredentialContext } from '../canopy-cloud/client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { WorkspaceIdentityInUseError } from './workspace-service';
import { isRetiredTemporaryWorkspace } from '@canopy/desktop-shared/lib/workspace-visibility';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ORG_PROJECT_LIMITS,
  isOrgProjectCatalogSetupSupported,
  hasCompleteOrgProjectRepositories,
  type ClaimOrgProjectInstanceRequest,
  type ClaimOrgProjectInstanceResponse,
  type CompleteOrgProjectInstanceRequest,
  type CreateMemberMultiRepoOrgProjectRequest,
  type CreateMemberOrgProjectRequest,
  type OrgProjectActivityTransferCounts,
  type OrgProjectActivityTransferRequest,
  type OrgProjectSetupProgress,
  type OrgProjectSummary,
  type PersonalActivityReturnRequest,
} from '@canopy/protocol/org-projects';
import type {
  DesktopOrgProjectCatalogSnapshot,
  OrgProjectConversionErrorCode,
  OrgProjectConversionResult,
  OrgProjectConvertCoworkWorkspaceRequest,
  OrgProjectConvertMultiRepoWorkspaceRequest,
  OrgProjectConvertWorkspaceRequest,
  OrgProjectOwnershipChangedEvent,
  PreferencesData,
  SidebarItem,
  TelemetrySharingPreferences,
  WorkspaceContext,
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
} from '@canopy/desktop-shared/types';
import { resolveActivityRepairSharing } from '@canopy/desktop-shared/lib/telemetry-enforcement';
import {
  activityRepairTarget,
  classifyActivityRepairFailure,
  type ActivityRepairLedger,
} from './activity-scope-repair';
import type {
  WorkspaceOwnership,
  WorkspaceOwnershipRead,
  WorkspaceOwnershipUpdate,
} from './workspace-persistence';
import type { WorkspaceIndexAuthority } from './workspace-index-repository';
import {
  computeRelationships,
  holdsOrganizationRepository,
} from './org-project-relationships';
import { normalizeRemoteUrl } from './repo-url-matcher';
import { isDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import {
  getProjectConfigFileCandidates,
  readCanopyJson,
  hasManifestRepos,
} from './canopy-json';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import type { WorkspaceOwnershipChange } from '../services/background-execution-rebinding';
import { writeFileAtomically } from './atomic-file';
import { isSameDataRoot } from './paths';
import {
  multiRepoSetupRepositories,
  writeMultiRepoSetupManifest,
  validateMultiRepoSetup,
  ownsMultiRepoSetup,
  validateMultiRepoSetupRepository,
  createMultiRepoSetupChildParent,
} from './org-project-multi-repo';
import { buildOrgProjectCloneUrl } from './org-project-clone-url';
import { classifyGitHubAuthFailure } from './github-push-auth-failure';
import {
  normalizeSetupJournal,
  serializeSetupJournal,
  setupOwner,
  type BoundCopyRepository,
  type SetupJournal,
  type SetupJournalV1,
  type SetupJournalV2,
  type MultiRepoSetupRepository,
  type SetupPhase,
} from './org-project-setup-journal';
import {
  isForkCopyRootReferenced,
  readForkCopyRootMarker,
} from './fork-copy-root-marker';

export type ActivityMoveReport = { projectId: string } & (
  | {
      result: 'answered';
      outcome: string;
      transferId: string | null;
      counts: OrgProjectActivityTransferCounts | null;
    }
  | {
      result: 'failed';
      status: number | null;
      serverCode: string | null;
      error: string;
    }
);

export interface OrgProjectMaterializationDeps {
  catalog: {
    list(context: WorkspaceContext): Promise<DesktopOrgProjectCatalogSnapshot>;
    refresh(
      context: WorkspaceContext,
      options: { force: true },
    ): Promise<DesktopOrgProjectCatalogSnapshot>;
  };
  cowork: {
    setUp(input: {
      organizationId: string;
      projectId: string;
      name: string;
    }): Promise<{ instanceId: string }>;
  };
  cloud: {
    claim(
      projectId: string,
      request: ClaimOrgProjectInstanceRequest,
      credentialContext?: CanopyCloudCredentialContext,
    ): Promise<ClaimOrgProjectInstanceResponse>;
    complete(
      instanceId: string,
      request: CompleteOrgProjectInstanceRequest,
      credentialContext?: CanopyCloudCredentialContext,
    ): Promise<unknown>;
    detach(
      instanceId: string,
      credentialContext?: CanopyCloudCredentialContext,
      fence?: Pick<
        CompleteOrgProjectInstanceRequest,
        'operationId' | 'fencingGeneration'
      >,
    ): Promise<unknown>;
    createMemberMultiRepoProject(
      request: CreateMemberMultiRepoOrgProjectRequest,
      credentialContext?: CanopyCloudCredentialContext,
    ): Promise<OrgProjectSummary>;
    createMemberCoworkProject(
      request: Extract<CreateMemberOrgProjectRequest, { kind: 'COWORK' }>,
    ): Promise<OrgProjectSummary>;
    moveActivity(
      projectId: string,
      request: OrgProjectActivityTransferRequest,
      credentialContext?: CanopyCloudCredentialContext,
    ): Promise<unknown>;
    returnPersonalActivity(
      request: PersonalActivityReturnRequest,
    ): Promise<unknown>;
  };
  activityRepair: {
    sharingFor(
      organizationId: string,
    ): Promise<TelemetrySharingPreferences | null>;
    ledger: ActivityRepairLedger;
  };
  git: {
    initializeRoot?(
      path: string,
      name: string,
      repositories?: readonly MultiRepoSetupRepository[],
    ): Promise<void>;
    clone(
      url: string,
      dest: string,
      options: { signal: AbortSignal; onProgress: (percent: number) => void },
    ): Promise<void>;
  };
  workspace: {
    buildLocalWorkspaceId(repoName: string, items: SidebarItem[]): string;
    createBoundWorkspace(
      path: string,
      localWorkspaceId: string,
      owner: WorkspaceOwnerBinding,
      preferredName?: string,
    ): Promise<void>;
    createBoundMultiRepoWorkspace?(input: {
      path: string;
      localWorkspaceId: string;
      owner: WorkspaceOwnerBinding;
      name: string;
      repositories: MultiRepoSetupRepository[];
    }): Promise<void>;
    createBoundCopyWorkspace?(input: {
      path: string;
      localWorkspaceId: string;
      owner: WorkspaceOwnerBinding;
      name: string;
      copyRepositories: BoundCopyRepository[];
    }): Promise<void>;
    removeBoundCopyWorkspace?(
      localWorkspaceId: string,
      instanceId: string,
    ): Promise<boolean>;
    applyManagedPrivateMemory(input: {
      workspaceId: string;
      organizationId: string;
      projectId: string;
      privateMemory: boolean;
    }): Promise<void>;
    removeBoundWorkspace(
      localWorkspaceId: string,
      instanceId: string,
    ): Promise<boolean>;
    readOwnership(workspaceId: string): Promise<WorkspaceOwnershipRead>;
    updateOwnership(
      workspaceId: string,
      update: (
        current: Extract<WorkspaceOwnershipRead, { authority: 'ok' }>,
      ) => WorkspaceOwnership | null,
    ): Promise<WorkspaceOwnershipUpdate>;
    readRemoteUrl(repoPath: string): Promise<string | null>;
  };
  backgroundExecution: {
    ownershipChanged(change: WorkspaceOwnershipChange): Promise<void>;
  };
  reportActivityMove(report: ActivityMoveReport): void;
  resolveDeviceId(): Promise<string>;
  readInstallationGeneration(deviceId: string): Promise<number>;
  now(): string;
  paths: {
    setupsDir(): string;
    coworkRootDir(
      workspaceId: string,
      externalPath: string | undefined,
    ): string;
  };
  automaticConversionAllowed?(
    organizationId: string,
    accountId: string,
  ): Promise<boolean>;
  access(): Promise<{
    context: WorkspaceContext;
    accountId: string;
    enabled: boolean;
    capabilities: readonly string[];
  }>;
  preferences(): Promise<
    Pick<
      PreferencesData,
      'orgProjectDefaultDestinationRoot' | 'orgProjectCloneProtocol'
    >
  >;
  readItems(): Promise<SidebarItem[]>;
  readAttachedRepositories(
    items: readonly SidebarItem[],
  ): Promise<ReadonlyArray<{ repoPath: string }>>;
  readIndexedAttachedRepositories(): Promise<
    ReadonlyArray<{ repoPath: string }>
  >;
  readItemsSnapshot(): Promise<{
    items: SidebarItem[];
    authority: WorkspaceIndexAuthority;
    everyItemLoaded: boolean;
  }>;
  hasPersonalRelationship(projectId: string): Promise<boolean>;
  resolveTokenSource(): Promise<'pat' | 'gh-cli' | 'none'>;
  cloneBase?: string;
  checkpointed?(
    journal: Pick<SetupJournal, 'journalId' | 'projectId'>,
    phase: SetupPhase,
  ): Promise<void>;
}
export interface OrgProjectSetupScope {
  organizationId: string;
  accountId: string;
  deviceId: string;
}
export interface OrgProjectMaterialization {
  startSetup(
    projectId: string,
    destinationRoot: string,
    scope?: OrgProjectSetupScope,
  ): Promise<OrgProjectSetupProgress>;
  cancelSetup(projectId: string, scope?: OrgProjectSetupScope): Promise<void>;
  adoptCheckout(
    input: {
      projectId: string;
      organizationId: string;
      path: string;
      preferredName: string;
    },
    options?: { createdRepo?: boolean },
  ): Promise<{ localWorkspaceId: string }>;
  setupFromFolder(
    projectId: string,
    path: string,
  ): Promise<OrgProjectSetupProgress>;
  convertWorkspace(
    request: OrgProjectConvertWorkspaceRequest,
    options?: OrgProjectConversionOptions,
  ): Promise<OrgProjectConversionResult>;
  convertMultiRepoWorkspace(
    request: OrgProjectConvertMultiRepoWorkspaceRequest,
    options?: OrgProjectConversionOptions,
  ): Promise<OrgProjectConversionResult>;
  convertCoworkWorkspace(
    request: OrgProjectConvertCoworkWorkspaceRequest,
    options?: Pick<OrgProjectConversionOptions, 'assertCanStart'>,
  ): Promise<OrgProjectConversionResult>;
  onOwnershipChanged(
    listener: (event: OrgProjectOwnershipChangedEvent) => void,
  ): () => void;
  sweepInterruptedSetups(): Promise<void>;
  hasPendingSetup(workspaceId: string): Promise<boolean>;
  subscribe(listener: (progress: OrgProjectSetupProgress) => void): () => void;
}
export interface OrgProjectConversionOptions {
  credentialContext?: CanopyCloudCredentialContext;
  beforeMutation?: () => Promise<void>;
  assertCanStart?: () => void;
  onMemberCreated?: (projectId: string) => Promise<void>;
  privateMemory?: boolean;
  automatic?: boolean;
  memberCreated?: boolean;
}

export class OrgProjectAdoptionError extends Error {
  constructor(
    message: string,
    readonly completionSent: boolean,
  ) {
    super(message);
    this.name = 'OrgProjectAdoptionError';
  }
}
function repairOutcome(response: unknown): string {
  return typeof response === 'object' &&
    response !== null &&
    'outcome' in response &&
    typeof response.outcome === 'string'
    ? response.outcome.slice(0, 64)
    : 'done';
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function transferCounts(
  value: unknown,
): OrgProjectActivityTransferCounts | null {
  if (!isObject(value)) return null;
  const {
    worktrees,
    turns,
    plans,
    pullRequests,
    skippedPullRequests,
    pipelineRuns,
    rekeyedBodies,
  } = value;
  if (
    typeof worktrees !== 'number' ||
    typeof turns !== 'number' ||
    typeof plans !== 'number' ||
    typeof pullRequests !== 'number' ||
    typeof skippedPullRequests !== 'number' ||
    typeof pipelineRuns !== 'number' ||
    typeof rekeyedBodies !== 'number'
  )
    return null;
  return {
    worktrees,
    turns,
    plans,
    pullRequests,
    skippedPullRequests,
    pipelineRuns,
    rekeyedBodies,
  };
}
function answeredMove(
  projectId: string,
  response: unknown,
): ActivityMoveReport {
  const transferId = isObject(response) ? response.transferId : undefined;
  return {
    projectId,
    result: 'answered',
    outcome: repairOutcome(response),
    transferId: typeof transferId === 'string' ? transferId : null,
    counts: transferCounts(isObject(response) ? response.counts : undefined),
  };
}
function isInstanceAlreadyReleased(error: unknown): boolean {
  return (
    error instanceof CanopyCloudClientError &&
    ((error.status === 404 && error.serverCode === 'not_found') ||
      (error.status === 403 && error.serverCode === 'forbidden'))
  );
}
function failedMove(projectId: string, error: unknown): ActivityMoveReport {
  const cloud = error instanceof CanopyCloudClientError ? error : undefined;
  return {
    projectId,
    result: 'failed',
    status: cloud?.status ?? null,
    serverCode: cloud?.serverCode ?? null,
    error: error instanceof Error ? error.message : String(error),
  };
}
async function recordFailure(
  error: unknown,
  record: (outcome: string) => Promise<void>,
): Promise<void> {
  const failure = classifyActivityRepairFailure(error);
  if (failure !== 'retry') await record(failure);
}
class SetupError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const COPY = {
  claiming: 'Claiming a setup slot',
  materializing: 'Setting up the project',
  credentials: 'Cloning with your Git credentials',
  ready: 'Ready',
  'needs-credentials': 'GitHub access is needed to clone this repository',
  'github-not-authenticated':
    'GitHub access is needed to clone this repository',
  'unsupported-topology':
    'This repository holds several projects, which is not supported yet',
  'unsupported-multi-repo':
    'This project has several repositories, which setup does not support yet',
  'claim-expired':
    'Your files are ready, but setup lost its place in the queue before it finished',
  'unsupported-location':
    'This project does not run on your machine, so it cannot be set up here',
  'unsupported-project-file':
    "This repository's project file cannot be read safely",
  'access-removed': 'Your access to this project changed',
  'completion-pending':
    'Your files are ready, but setup did not finish with your organization',
  superseded: 'A newer setup of this project superseded this attempt',
  cancelled: 'Setup cancelled',
};
function fail(code: keyof typeof COPY): never {
  throw new SetupError(code, COPY[code]);
}
class ConversionRefusal extends Error {
  constructor(readonly code: OrgProjectConversionErrorCode) {
    super(code);
  }
}
function refuse(code: OrgProjectConversionErrorCode): never {
  throw new ConversionRefusal(code);
}
function conversionFailureCode(
  error: unknown,
  setupCode: string,
): OrgProjectConversionErrorCode {
  if (error instanceof ConversionRefusal) return error.code;
  if (setupCode === 'access-removed') return 'project-unavailable';
  if (
    setupCode === 'completion-pending' ||
    (error instanceof CanopyCloudClientError && error.code === 'network-error')
  )
    return 'offline';
  return 'conversion-failed';
}
function memberProjectRefusal(error: unknown): OrgProjectConversionErrorCode {
  if (!(error instanceof CanopyCloudClientError)) return 'conversion-failed';
  if (error.code === 'network-error') return 'offline';
  if (error.status === 409 && error.serverCode === 'member_project_limit')
    return 'member-project-limit';
  if (error.status === 409 && error.serverCode === 'repository_mismatch')
    return 'repository-mismatch';
  if (error.status === 404 || error.status === 403)
    return 'project-unavailable';
  return 'conversion-failed';
}
function multiRepoCheckouts(
  item: Extract<SidebarItem, { type: 'multi-repo' }>,
): string[] {
  const paths = [
    item.sourceRepoPath,
    ...item.repos.map((repo): string => repo.repoPath),
  ].flatMap((path): string[] => (path ? [resolve(path)] : []));
  return Array.from(new Set(paths));
}
function sameTransfer(
  left: WorkspaceOwnershipTransfer | undefined,
  right: WorkspaceOwnershipTransfer | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  );
}
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return false;
    throw error;
  }
}
function key(
  accountId: string,
  deviceId: string,
  projectId: string,
  attemptNonce: string,
): string {
  return createHash('sha256')
    .update(`${accountId}:${deviceId}:${projectId}:${attemptNonce}`)
    .digest('hex');
}
const MAX_MANIFEST_BYTES = 1024 * 1024;

const RECLAIM_CAPABILITY = 'org-project-reclaim-v1';

export async function rejectUnsafeManifest(stagingPath: string): Promise<void> {
  for (const candidate of getProjectConfigFileCandidates(stagingPath)) {
    let info;
    try {
      info = await lstat(candidate);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES)
      fail('unsupported-project-file');
  }
}

const NONCES = 'attempt-nonces.json';

interface AttemptIdentity {
  nonce: string;
  localWorkspaceId: string;
}

function normalizeAttemptIdentity(value: unknown): AttemptIdentity | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  const { nonce, localWorkspaceId } = record;
  if (typeof nonce !== 'string' || typeof localWorkspaceId !== 'string')
    return null;
  return { nonce, localWorkspaceId };
}

async function readAttemptNonces(
  dir: string,
): Promise<Record<string, AttemptIdentity>> {
  try {
    const text = await readFile(join(dir, NONCES), 'utf8');
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      throw new Error('Corrupt setup identity store');
    const record: Record<string, unknown> = Object.fromEntries(
      Object.entries(raw),
    );
    const { version, nonces } = record;
    if (
      version !== 2 ||
      typeof nonces !== 'object' ||
      nonces === null ||
      Array.isArray(nonces)
    )
      throw new Error('Unknown setup identity store version');
    const entries: Array<[string, AttemptIdentity]> = [];
    for (const [projectId, value] of Object.entries(nonces)) {
      const identity = normalizeAttemptIdentity(value);
      if (!identity) throw new Error('Corrupt setup identity record');
      entries.push([projectId, identity]);
    }
    return Object.fromEntries(entries);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error('Corrupt setup identity store');
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return {};
    throw error;
  }
}

function serializeAttemptNonces(
  nonces: Record<string, AttemptIdentity>,
): string {
  return JSON.stringify({ version: 2, nonces });
}

interface Attempt {
  credentialContext?: CanopyCloudCredentialContext;
  beforeMutation?: () => Promise<void>;
  controller: AbortController;
  claimSent?: boolean;
  first: OrgProjectSetupProgress;
  done: Promise<void>;
  journal?: SetupJournal;
  promoted: boolean;
  completionSent?: boolean;
  claimed?: string;
  renamed?: boolean;
  bindStarted?: boolean;
  ownsStaging: boolean;
  sharedClaim?: Pick<
    CompleteOrgProjectInstanceRequest,
    'operationId' | 'fencingGeneration'
  >;
  scope?: OrgProjectSetupScope;
  observationScope?: OrgProjectSetupScope;
  conversion?: boolean;
  adoption?: boolean;
  quiet?: boolean;
}

export function createOrgProjectMaterialization(
  deps: OrgProjectMaterializationDeps,
): OrgProjectMaterialization {
  const attempts = new Map<string, Attempt>();
  function matchesScope(
    actual: OrgProjectSetupScope | undefined,
    expected: OrgProjectSetupScope,
  ): boolean {
    return (
      actual?.accountId === expected.accountId &&
      actual.deviceId === expected.deviceId &&
      actual.organizationId === expected.organizationId
    );
  }
  const listeners = new Set<(progress: OrgProjectSetupProgress) => void>();
  const ownershipListeners = new Set<
    (event: OrgProjectOwnershipChangedEvent) => void
  >();
  const changingWorkspaces = new Set<string>();
  async function rebindBackgroundExecution(
    change: WorkspaceOwnershipChange,
  ): Promise<void> {
    await deps.backgroundExecution
      .ownershipChanged(change)
      .catch((): void => {});
  }
  function emitOwnership(event: OrgProjectOwnershipChangedEvent): void {
    for (const listener of Array.from(ownershipListeners)) {
      try {
        listener(event);
      } catch {}
    }
  }
  let sweeping: Promise<void> | undefined;
  function emit(
    projectId: string,
    state: OrgProjectSetupProgress['state'],
    message: string,
    journal?: Pick<SetupJournal, 'instanceId'>,
    percent: number | null = null,
    errorCode?: string,
  ): OrgProjectSetupProgress {
    const progress: OrgProjectSetupProgress = {
      projectId,
      instanceId: journal?.instanceId ?? null,
      state,
      message,
      percent,
      updatedAt: deps.now(),
      ...(errorCode ? { errorCode } : {}),
    };
    if (attempts.get(projectId)?.quiet === true) return progress;
    for (const listener of Array.from(listeners)) {
      try {
        listener(progress);
      } catch {}
    }
    return progress;
  }
  let nonceWrites: Promise<unknown> = Promise.resolve();
  function serializeNonceWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = nonceWrites.then(work, work);
    nonceWrites = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  async function attemptNonce(
    projectId: string,
    localWorkspaceId: string,
  ): Promise<AttemptIdentity> {
    return serializeNonceWrite(() =>
      readOrCreateAttemptNonce(projectId, localWorkspaceId),
    );
  }
  async function readOrCreateAttemptNonce(
    projectId: string,
    localWorkspaceId: string,
  ): Promise<AttemptIdentity> {
    const dir = deps.paths.setupsDir();
    const nonces = await readAttemptNonces(dir);
    const current = nonces[projectId];
    if (current) return current;
    const next: AttemptIdentity = { nonce: randomUUID(), localWorkspaceId };
    await mkdir(dir, { recursive: true });
    await writeFileAtomically(
      join(dir, NONCES),
      serializeAttemptNonces({ ...nonces, [projectId]: next }),
      { mode: 0o600 },
    );
    return next;
  }
  async function rotateAttemptNonce(projectId: string): Promise<void> {
    return serializeNonceWrite(() => dropAttemptNonce(projectId));
  }
  async function dropAttemptNonce(projectId: string): Promise<void> {
    const dir = deps.paths.setupsDir();
    const nonces = await readAttemptNonces(dir);
    if (!nonces[projectId]) return;
    const rest = Object.fromEntries(
      Object.entries(nonces).filter(([id]) => id !== projectId),
    );
    if (Object.keys(rest).length === 0) {
      await rm(join(dir, NONCES), { force: true });
      return;
    }
    await mkdir(dir, { recursive: true });
    await writeFileAtomically(join(dir, NONCES), serializeAttemptNonces(rest), {
      mode: 0o600,
    });
  }
  async function checkpoint(
    journal: SetupJournal,
    phase: SetupPhase,
    errorCode?: string,
  ): Promise<void> {
    journal.phase = phase;
    journal.updatedAt = deps.now();
    journal.errorCode = errorCode;
    await mkdir(deps.paths.setupsDir(), { recursive: true });
    await writeFileAtomically(
      join(deps.paths.setupsDir(), `${journal.journalId}.json`),
      serializeSetupJournal(journal),
      { mode: 0o600 },
    );
    await deps.checkpointed?.(journal, phase);
    if (
      journal.conversion === undefined &&
      !(journal.version === 1 && journal.copy !== undefined) &&
      ['validated', 'promoted', 'bound', 'completing'].includes(phase)
    )
      emit(journal.projectId, 'materializing', COPY.materializing, journal);
  }
  async function restorePersonal(journal: SetupJournal): Promise<boolean> {
    const outcome = await deps.workspace.updateOwnership(
      journal.localWorkspaceId,
      (current) =>
        current.owner?.instanceId === journal.instanceId &&
        current.owner.projectId === journal.projectId
          ? {
              owner: undefined,
              ownershipTransfer: journal.conversion?.previousOwnershipTransfer,
            }
          : null,
    );
    if (outcome === 'written')
      emitOwnership({
        workspaceId: journal.localWorkspaceId,
        organizationId: journal.organizationId,
        projectId: journal.projectId,
        owner: 'personal',
      });
    return outcome !== 'unreadable';
  }
  async function validateRoot(root: string): Promise<string> {
    if (
      typeof root !== 'string' ||
      !isAbsolute(root) ||
      !(await stat(root).catch((): null => null))?.isDirectory()
    )
      throw new SetupError(
        'invalid-destination',
        'Choose an existing absolute destination folder',
      );
    const canonical = await realpath(root);
    if (await isSameDataRoot(homedir(), canonical))
      throw new SetupError(
        'invalid-destination',
        'Couldn\'t use your home folder for projects. Choose or create a folder in it, for example "code".',
      );
    const items = await deps.readItems();
    const paths = items.flatMap((item) =>
      item.type === 'single-repo'
        ? [item.repoPath]
        : item.type === 'multi-repo'
          ? [item.sourceRepoPath, ...item.repos.map((repo) => repo.repoPath)]
          : [],
    );
    for (const { repoPath } of await deps.readAttachedRepositories(items))
      paths.push(repoPath);
    for (const path of paths) {
      if (!path) continue;
      const checkout = await realpath(path).catch(() => null);
      if (checkout && inside(checkout, canonical))
        throw new SetupError(
          'invalid-destination',
          'Choose a destination outside existing workspaces',
        );
    }
    return canonical;
  }
  async function validateCompleteCheckout(
    path: string,
    journal: SetupJournalV2,
  ): Promise<boolean> {
    if (!(await validateMultiRepoSetup(path, journal))) return false;
    for (const entry of journal.repositories) {
      const actual = await deps.workspace.readRemoteUrl(
        join(path, entry.relativePath),
      );
      const expected = buildOrgProjectCloneUrl(
        entry.repository,
        'https',
        deps.cloneBase,
      );
      if (!actual) return false;
      const remote = normalizeRemoteUrl(actual, true);
      const expectedRemote = normalizeRemoteUrl(expected, true);
      if (
        actual !== expected &&
        (remote === null ||
          expectedRemote === null ||
          remote !== expectedRemote)
      )
        return false;
    }
    return true;
  }
  async function renewMultiRepoClaim(journal: SetupJournalV2): Promise<void> {
    const current = await deps.cloud.claim(journal.projectId, {
      deviceId: journal.deviceId,
      installationGeneration: journal.installationGeneration,
      localWorkspaceId: journal.localWorkspaceId,
      idempotencyKey: journal.idempotencyKey,
      materializationVersion: 1,
      expectedDefinitionRevision: journal.definitionRevision,
    });
    if (
      current.instanceId !== journal.instanceId ||
      current.operationId !== journal.operationId ||
      current.fencingGeneration !== journal.fencingGeneration ||
      current.state !== 'CLAIMED'
    )
      fail('superseded');
  }
  async function cloneMultiRepo(
    journal: SetupJournalV2,
    attempt: Attempt,
    protocol: 'https' | 'ssh',
  ): Promise<void> {
    if (!deps.git.initializeRoot) fail('unsupported-multi-repo');
    const signal = attempt.controller.signal;
    if (!(await exists(join(journal.stagingPath, '.git')))) {
      await deps.git.initializeRoot(
        journal.stagingPath,
        journal.projectName,
        journal.repositories,
      );
      await createMultiRepoSetupChildParent(journal.stagingPath);
      await writeMultiRepoSetupManifest(journal.stagingPath, journal);
    } else if (!(await ownsMultiRepoSetup(journal.stagingPath, journal)))
      throw new Error('The staging directory ownership cannot be verified');
    for (const entry of journal.repositories) {
      if (signal.aborted) fail('cancelled');
      await checkAccess(journal);
      await renewMultiRepoClaim(journal);
      const path = join(journal.stagingPath, entry.relativePath);
      if (entry.validated) {
        if (
          !(await validateMultiRepoSetupRepository(journal.stagingPath, entry))
        )
          throw new Error('A validated clone checkpoint changed');
      } else {
        if (await exists(path))
          throw new Error('An incomplete clone requires inspection');
        await deps.git.clone(
          buildOrgProjectCloneUrl(entry.repository, protocol, deps.cloneBase),
          path,
          { signal, onProgress: (): void => {} },
        );
        if (
          !(await validateMultiRepoSetupRepository(journal.stagingPath, entry))
        )
          fail('unsupported-topology');
        entry.validated = true;
        await checkpoint(journal, 'cloning');
      }
    }
    if (!(await validateCompleteCheckout(journal.stagingPath, journal)))
      fail('unsupported-topology');
  }
  async function checkAccess(journal: SetupJournal): Promise<WorkspaceContext> {
    const access = await deps.access();
    const deviceId = await deps.resolveDeviceId();
    const recovery =
      journal.version === 2 &&
      ['promoted', 'bound', 'completing', 'reclaiming'].includes(journal.phase);
    if (
      (!recovery &&
        (!access.enabled ||
          !access.capabilities.includes('org-projects-v1'))) ||
      key(
        access.accountId,
        deviceId,
        journal.projectId,
        journal.attemptNonce,
      ) !== journal.idempotencyKey
    )
      fail('access-removed');
    const context: WorkspaceContext = {
      kind: 'organization',
      organizationId: journal.organizationId,
    };
    const snapshot = await deps.catalog.refresh(context, { force: true });
    if (snapshot.error === 'offline') {
      if (['promoted', 'bound', 'completing'].includes(journal.phase))
        fail('completion-pending');
      throw new SetupError(
        'offline',
        'Project access could not be checked while offline',
      );
    }
    if (
      snapshot.stale ||
      snapshot.error ||
      !snapshot.projects.some(
        (row) =>
          row.id === journal.projectId &&
          row.organizationId === journal.organizationId &&
          row.listed &&
          row.capabilities.use &&
          (journal.version !== 2 ||
            (row.revision === journal.definitionRevision &&
              isOrgProjectCatalogSetupSupported(row) &&
              JSON.stringify(row.repositories) ===
                JSON.stringify(
                  journal.repositories.map((entry) => entry.repository),
                ))),
      )
    )
      fail('access-removed');
    return context;
  }
  async function bindCheckout(
    journal: SetupJournal,
    path: string,
    preferredName?: string,
  ): Promise<void> {
    const bound = (await deps.readItems()).find(
      (item) =>
        item.owner?.type === 'organization' &&
        item.owner.projectId === journal.projectId &&
        item.owner.organizationId === journal.organizationId,
    );
    if (bound && bound.id !== journal.localWorkspaceId)
      throw new SetupError(
        'project-already-bound',
        'This project is already a workspace',
      );
    const owner = setupOwner(journal);
    if (journal.version === 1 && journal.copy !== undefined) {
      if (!deps.workspace.createBoundCopyWorkspace)
        fail('unsupported-multi-repo');
      await deps.workspace.createBoundCopyWorkspace({
        path,
        localWorkspaceId: journal.localWorkspaceId,
        owner,
        name: journal.copy.name,
        copyRepositories: journal.copy.repositories,
      });
    } else if (journal.version === 2) {
      if (
        !deps.workspace.createBoundMultiRepoWorkspace ||
        !(await validateCompleteCheckout(path, journal))
      )
        fail('unsupported-multi-repo');
      await deps.workspace.createBoundMultiRepoWorkspace({
        path,
        localWorkspaceId: journal.localWorkspaceId,
        owner,
        name: journal.projectName,
        repositories: journal.repositories,
      });
    } else if (preferredName === undefined) {
      await deps.workspace.createBoundWorkspace(
        path,
        journal.localWorkspaceId,
        owner,
      );
    } else {
      await deps.workspace.createBoundWorkspace(
        path,
        journal.localWorkspaceId,
        owner,
        preferredName,
      );
    }
    const summary = await deps.catalog.list({
      kind: 'organization',
      organizationId: journal.organizationId,
    });
    const project = summary.projects.find(
      (row) => row.id === journal.projectId,
    );
    if (!project) fail('access-removed');
    if (typeof project.privateMemory === 'boolean') {
      await deps.workspace.applyManagedPrivateMemory({
        workspaceId: journal.localWorkspaceId,
        organizationId: journal.organizationId,
        projectId: journal.projectId,
        privateMemory: project.privateMemory,
      });
    }
  }

  function resumable(journal: SetupJournal): boolean {
    if (journal.version === 1 && journal.copy !== undefined)
      return ['completing', 'reclaiming'].includes(journal.phase);
    return (
      journal.conversion === undefined &&
      journal.adoption === undefined &&
      ['promoted', 'bound', 'completing', 'reclaiming'].includes(journal.phase)
    );
  }
  function phaseOf(journal: SetupJournal): SetupPhase {
    return journal.phase;
  }
  async function repositoryAt(path: string): Promise<boolean> {
    const info = await lstat(path).catch((): null => null);
    if (!info?.isDirectory()) return false;
    return (await lstat(join(path, '.git')).catch((): null => null)) !== null;
  }
  async function promotedCheckout(
    journal: SetupJournal,
  ): Promise<'staged' | 'renamed' | null> {
    const root = await realpath(journal.destinationRoot).catch(
      (): null => null,
    );
    if (root !== journal.destinationRoot) return null;
    const staged = await exists(journal.stagingPath);
    const renamed = await exists(journal.finalPath);
    if (
      staged &&
      !renamed &&
      (journal.version === 2
        ? await validateCompleteCheckout(journal.stagingPath, journal)
        : await repositoryAt(journal.stagingPath))
    )
      return 'staged';
    if (
      renamed &&
      !staged &&
      (journal.version === 2
        ? await validateCompleteCheckout(journal.finalPath, journal)
        : await repositoryAt(journal.finalPath))
    )
      return 'renamed';
    return null;
  }
  async function canResume(journal: SetupJournal): Promise<boolean> {
    if (journal.version === 1 && journal.copy !== undefined)
      return copyBoundTo(journal);
    if (journal.version === 2) {
      if (journal.phase === 'promoted')
        return (await promotedCheckout(journal)) !== null;
      if (!(await validateCompleteCheckout(journal.finalPath, journal)))
        return false;
      return journal.phase === 'bound' || (await boundTo(journal));
    }
    if (journal.phase === 'promoted')
      return (await promotedCheckout(journal)) !== null;
    if (journal.phase === 'bound')
      return (
        (await promotedCheckout(journal)) === 'renamed' ||
        ((await boundTo(journal)) && (await repositoryAt(journal.finalPath)))
      );
    return boundTo(journal);
  }
  async function boundTo(
    journal: SetupJournal,
    items?: readonly SidebarItem[],
  ): Promise<boolean> {
    return (items ?? (await deps.readItems())).some(
      (item): boolean =>
        item.id === journal.localWorkspaceId &&
        item.owner?.type === 'organization' &&
        item.owner.organizationId === journal.organizationId &&
        item.owner.projectId === journal.projectId &&
        item.owner.instanceId === journal.instanceId,
    );
  }
  async function copyBoundTo(journal: SetupJournal): Promise<boolean> {
    const index = await deps.readItemsSnapshot();
    if (index.authority !== 'ok' && index.authority !== 'absent')
      throw new Error('copy binding could not be read');
    return boundTo(journal, index.items);
  }
  function canFinishNow(
    access: Awaited<ReturnType<OrgProjectMaterializationDeps['access']>>,
    deviceId: string,
    journal: SetupJournal,
  ): boolean {
    return (
      (journal.version === 2 || access.enabled) &&
      access.accountId !== '' &&
      (journal.version === 2 ||
        access.capabilities.includes('org-projects-v1')) &&
      (journal.phase !== 'reclaiming' ||
        access.capabilities.includes(RECLAIM_CAPABILITY)) &&
      key(
        access.accountId,
        deviceId,
        journal.projectId,
        journal.attemptNonce,
      ) === journal.idempotencyKey
    );
  }
  async function reclaimAndFinish(
    journal: SetupJournal,
    attempt: Attempt,
  ): Promise<void> {
    attempt.journal = journal;
    attempt.promoted = true;
    attempt.renamed = true;
    attempt.bindStarted = true;
    const access = await deps.access();
    const deviceId = await deps.resolveDeviceId();
    if (
      !access.enabled ||
      !access.capabilities.includes('org-projects-v1') ||
      key(
        access.accountId,
        deviceId,
        journal.projectId,
        journal.attemptNonce,
      ) !== journal.idempotencyKey
    )
      fail('access-removed');
    if (!access.capabilities.includes(RECLAIM_CAPABILITY))
      fail('claim-expired');
    const installationGeneration =
      await deps.readInstallationGeneration(deviceId);
    emit(journal.projectId, 'materializing', COPY.materializing, journal);
    let claim: ClaimOrgProjectInstanceResponse;
    try {
      claim = await deps.cloud.claim(journal.projectId, {
        deviceId,
        installationGeneration,
        localWorkspaceId: journal.localWorkspaceId,
        idempotencyKey: key(
          access.accountId,
          deviceId,
          journal.projectId,
          `${journal.attemptNonce}:reclaim:${journal.fencingGeneration}`,
        ),
        ...(journal.version === 2
          ? {
              materializationVersion: 1 as const,
              expectedDefinitionRevision: journal.definitionRevision,
            }
          : {}),
        reclaim: {
          instanceId: journal.instanceId,
          operationId: journal.operationId,
          fencingGeneration: journal.fencingGeneration,
        },
      });
    } catch (error) {
      if (
        error instanceof CanopyCloudClientError &&
        error.status === 409 &&
        error.serverCode === 'conflict'
      )
        fail('superseded');
      throw error;
    }
    if (
      claim.instanceId !== journal.instanceId ||
      claim.fencingGeneration < journal.fencingGeneration
    )
      throw new Error('Invalid reclaim');
    journal.operationId = claim.operationId;
    journal.fencingGeneration = claim.fencingGeneration;
    await checkpoint(journal, 'reclaiming', 'claim-expired');
    await bindCheckout(journal, journal.finalPath);
    await finish(journal, attempt);
  }
  async function resumeSetup(
    journal: SetupJournal,
    attempt: Attempt,
  ): Promise<void> {
    if (journal.version === 2) {
      await checkAccess(journal);
      if (!(await canResume(journal))) fail('unsupported-multi-repo');
    }
    if (journal.phase === 'reclaiming') {
      await reclaimAndFinish(journal, attempt);
      return;
    }
    attempt.journal = journal;
    attempt.promoted = true;
    const access = await deps.access();
    const deviceId = await deps.resolveDeviceId();
    if (
      (journal.version !== 2 &&
        (!access.enabled ||
          !access.capabilities.includes('org-projects-v1'))) ||
      key(
        access.accountId,
        deviceId,
        journal.projectId,
        journal.attemptNonce,
      ) !== journal.idempotencyKey
    )
      fail('access-removed');
    emit(journal.projectId, 'materializing', COPY.materializing, journal);
    const binds = journal.phase === 'promoted' || journal.phase === 'bound';
    if (
      journal.phase === 'promoted' &&
      (await promotedCheckout(journal)) === 'staged'
    )
      await rename(journal.stagingPath, journal.finalPath);
    attempt.renamed = true;
    if (journal.phase === 'promoted') await checkpoint(journal, 'bound');
    attempt.bindStarted = true;
    if (binds) {
      await bindCheckout(journal, journal.finalPath);
      emitOwnership({
        workspaceId: journal.localWorkspaceId,
        organizationId: journal.organizationId,
        projectId: journal.projectId,
        owner: 'organization',
      });
    }
    try {
      await finish(journal, attempt);
    } catch (error) {
      if (
        error instanceof SetupError &&
        error.code === 'claim-expired' &&
        phaseOf(journal) === 'reclaiming'
      ) {
        await reclaimAndFinish(journal, attempt);
        return;
      }
      throw error;
    }
  }
  async function resumeInterrupted(journal: SetupJournal): Promise<void> {
    if (!(await canResume(journal))) {
      await retire(journal);
      return;
    }
    const access = await deps.access();
    if (!canFinishNow(access, await deps.resolveDeviceId(), journal)) return;
    const attempt: Attempt = {
      controller: new AbortController(),
      first: {
        projectId: journal.projectId,
        instanceId: journal.instanceId,
        state: 'materializing',
        message: COPY.materializing,
        percent: null,
        updatedAt: deps.now(),
      },
      done: Promise.resolve(),
      promoted: true,
      ownsStaging: false,
      quiet: true,
    };
    attempts.set(journal.projectId, attempt);
    attempt.done = resumeSetup(journal, attempt)
      .catch(async (error: unknown): Promise<void> => {
        await reportFailure(journal.projectId, attempt, error);
      })
      .finally((): void => {
        if (attempts.get(journal.projectId) === attempt)
          attempts.delete(journal.projectId);
      });
    await attempt.done;
  }
  async function finish(
    journal: SetupJournal,
    attempt: Attempt,
  ): Promise<void> {
    await attempt.beforeMutation?.();
    if (journal.version === 2) await checkAccess(journal);
    await checkpoint(journal, 'completing');
    attempt.completionSent = true;
    try {
      await deps.cloud.complete(
        journal.instanceId,
        {
          operationId: journal.operationId,
          fencingGeneration: journal.fencingGeneration,
          outcome: 'ready',
          ...(journal.version === 2
            ? { expectedDefinitionRevision: journal.definitionRevision }
            : {}),
        },
        ...(attempt.credentialContext ? [attempt.credentialContext] : []),
      );
    } catch (error) {
      if (
        error instanceof CanopyCloudClientError &&
        error.status === 409 &&
        error.serverCode === 'conflict'
      ) {
        attempt.completionSent = false;
        if (
          attempt.renamed === true &&
          attempt.conversion !== true &&
          attempt.adoption !== true &&
          (await deps.access().then(
            (access): boolean =>
              access.capabilities.includes(RECLAIM_CAPABILITY),
            (): boolean => false,
          ))
        ) {
          await checkpoint(journal, 'reclaiming', 'claim-expired');
          fail('claim-expired');
        }
        if (attempt.promoted) fail('claim-expired');
        fail('superseded');
      }
      if (
        error instanceof CanopyCloudClientError &&
        error.code === 'network-error'
      ) {
        fail('completion-pending');
      }
      throw error;
    }
    await checkpoint(journal, 'done').catch((): void => {});
    const rotated = await rotateAttemptNonce(journal.projectId).then(
      (): boolean => true,
      (): boolean => false,
    );
    if (rotated)
      await rm(join(deps.paths.setupsDir(), `${journal.journalId}.json`), {
        force: true,
      }).catch((): void => {});
    await deps.catalog
      .refresh(
        { kind: 'organization', organizationId: journal.organizationId },
        { force: true },
      )
      .catch((): void => {});
    emit(journal.projectId, 'ready', COPY.ready, journal);
  }
  async function reportFailure(
    projectId: string,
    attempt: Attempt,
    error: unknown,
  ): Promise<string> {
    const journal = attempt.journal;
    const cancelled =
      (attempt.controller.signal.aborted ||
        (error instanceof SetupError && error.code === 'cancelled')) &&
      !attempt.promoted;
    let code = error instanceof SetupError ? error.code : 'setup-failed';
    let message =
      error instanceof SetupError ? error.message : 'Project setup failed';
    if (error instanceof CanopyCloudClientError) {
      if (error.status === 409 && error.serverCode === 'conflict')
        code = 'claim-conflict';
      if (
        (error.status === 404 && error.serverCode === 'not_found') ||
        (error.status === 403 && error.serverCode === 'forbidden')
      ) {
        code = 'access-removed';
        message = COPY['access-removed'];
      }
    }
    if (cancelled) {
      code = 'cancelled';
      message = COPY.cancelled;
    }
    if (journal?.version === 2 && attempt.promoted) {
      emit(projectId, 'failed', message, journal, null, code);
      return code;
    }
    const definitive =
      cancelled ||
      code === 'superseded' ||
      code === 'access-removed' ||
      code === 'claim-conflict';
    if (
      journal !== undefined &&
      journal.conversion === undefined &&
      journal.adoption === undefined &&
      (journal.phase === 'reclaiming' ||
        (journal.phase === 'completing' && code !== 'claim-expired')) &&
      !definitive
    ) {
      const kept = journal.phase === 'reclaiming' ? 'claim-expired' : code;
      emit(
        projectId,
        'failed',
        journal.phase === 'reclaiming' ? COPY['claim-expired'] : message,
        journal,
        null,
        kept,
      );
      return kept;
    }
    const restoredConversion =
      attempt.conversion === true && journal && attempt.bindStarted
        ? await restorePersonal(journal).catch((): boolean => false)
        : undefined;
    const removedAdoption =
      attempt.adoption === true && journal && attempt.bindStarted
        ? attempt.completionSent
          ? false
          : await deps.workspace
              .removeBoundWorkspace(
                journal.localWorkspaceId,
                journal.instanceId,
              )
              .catch((): boolean => false)
        : undefined;
    const localBindingRetired =
      restoredConversion !== false && removedAdoption !== false;
    if (journal && localBindingRetired) {
      let retired =
        journal.version === 2
          ? false
          : await rotateAttemptNonce(projectId).then(
              (): boolean => true,
              (): boolean => false,
            );
      const cleanup = async (): Promise<void> => {
        if (!(attempt.ownsStaging || attempt.renamed) || attempt.bindStarted)
          return;
        const root = await realpath(journal.destinationRoot).catch(
          (): null => null,
        );
        if (
          root === journal.destinationRoot &&
          (journal.version !== 2 ||
            (await ownsMultiRepoSetup(journal.stagingPath, journal)))
        )
          await rm(attempt.renamed ? journal.finalPath : journal.stagingPath, {
            recursive: true,
            force: true,
          }).catch((): void => {});
      };
      if (journal.version === 1) await cleanup();
      let released = true;
      if (
        code !== 'superseded' &&
        (!attempt.completionSent || restoredConversion === true)
      )
        released =
          journal.version === 2
            ? await deps.cloud
                .detach(journal.instanceId, attempt.credentialContext, {
                  operationId: journal.operationId,
                  fencingGeneration: journal.fencingGeneration,
                })
                .then(
                  () => true,
                  () => false,
                )
            : await deps.cloud
                .detach(
                  journal.instanceId,
                  ...(attempt.credentialContext
                    ? [attempt.credentialContext]
                    : []),
                )
                .then(
                  () => true,
                  () => false,
                );
      if (journal.version === 2 && released) {
        await cleanup();
        retired = await rotateAttemptNonce(projectId).then(
          () => true,
          () => false,
        );
      }
      if (retired && (journal.version === 1 || released))
        await checkpoint(
          journal,
          cancelled ? 'cancelled' : 'failed',
          code,
        ).catch((): void => {});
    }
    if (!journal && attempt.claimed !== undefined) {
      let released = true;
      if (attempt.sharedClaim) {
        released = await deps.cloud
          .detach(
            attempt.claimed,
            attempt.credentialContext,
            attempt.sharedClaim,
          )
          .then(
            () => true,
            () => false,
          );
      } else
        await deps.cloud
          .detach(
            attempt.claimed,
            ...(attempt.credentialContext ? [attempt.credentialContext] : []),
          )
          .catch((): void => {});
      if (released) await rotateAttemptNonce(projectId);
    } else if (!journal && (!attempt.claimSent || definitive))
      await rotateAttemptNonce(projectId);
    if (attempt.conversion !== true)
      emit(
        projectId,
        cancelled ? 'cancelled' : 'failed',
        message,
        journal,
        null,
        code,
      );
    return code;
  }
  async function run(
    projectId: string,
    destinationRoot: string,
    attempt: Attempt,
  ): Promise<void> {
    const signal = attempt.controller.signal;
    const abort = (): void => {
      if (signal.aborted) fail('cancelled');
    };
    try {
      const hostAccess = await deps.access();
      if (
        attempt.scope &&
        (hostAccess.accountId !== attempt.scope.accountId ||
          (await deps.resolveDeviceId()) !== attempt.scope.deviceId)
      )
        fail('access-removed');
      const access = attempt.scope
        ? {
            ...hostAccess,
            context: {
              kind: 'organization' as const,
              organizationId: attempt.scope.organizationId,
            },
          }
        : hostAccess;
      if (access.context.kind !== 'organization' || !access.accountId)
        fail('access-removed');
      const { organizationId } = access.context;
      attempt.observationScope = {
        organizationId,
        accountId: access.accountId,
        deviceId: await deps.resolveDeviceId(),
      };
      const { found: saved, unreadable } = await journals();
      if (unreadable.length > 0)
        throw new Error('Setup recovery records are unreadable');
      const pending = saved.find(
        (journal) =>
          journal.projectId === projectId &&
          !['failed', 'cancelled'].includes(journal.phase),
      );
      if (
        pending?.version === 2 &&
        (pending.accountId !== access.accountId ||
          pending.deviceId !== (await deps.resolveDeviceId()))
      ) {
        emit(
          projectId,
          'failed',
          COPY['access-removed'],
          undefined,
          null,
          'access-removed',
        );
        return;
      }
      if (pending && resumable(pending) && (await canResume(pending))) {
        await resumeSetup(pending, attempt);
        return;
      }
      if (pending?.version === 2) {
        if (resumable(pending))
          throw new Error('Shared setup recovery requires inspection');
        attempt.journal = pending;
        const root = await realpath(pending.destinationRoot);
        if (
          root !== pending.destinationRoot ||
          (await exists(pending.finalPath))
        )
          throw new Error('The setup destination changed');
        await checkAccess(pending);
        await renewMultiRepoClaim(pending);
        if (!(await exists(pending.stagingPath))) {
          await mkdir(pending.stagingPath);
          attempt.ownsStaging = true;
        } else if (!(await ownsMultiRepoSetup(pending.stagingPath, pending)))
          throw new Error('The staging directory ownership cannot be verified');
        await checkpoint(pending, 'cloning');
        await cloneMultiRepo(
          pending,
          attempt,
          (await deps.preferences()).orgProjectCloneProtocol ?? 'https',
        );
        await checkpoint(pending, 'validated');
        await checkAccess(pending);
        await renewMultiRepoClaim(pending);
        if (signal.aborted) fail('cancelled');
        if (await exists(pending.finalPath))
          throw new Error('The setup destination changed');
        attempt.promoted = true;
        await checkpoint(pending, 'promoted');
        await rename(pending.stagingPath, pending.finalPath);
        attempt.renamed = true;
        await checkpoint(pending, 'bound');
        attempt.bindStarted = true;
        await bindCheckout(pending, pending.finalPath);
        await finish(pending, attempt);
        return;
      }
      if (pending) await retire(pending);
      if (!access.enabled || !access.capabilities.includes('org-projects-v1'))
        fail('access-removed');
      const snapshot = await deps.catalog.list(access.context);
      const project = snapshot.projects.find((row) => row.id === projectId);
      if (
        !project ||
        !project.listed ||
        !project.capabilities.use ||
        project.organizationId !== access.context.organizationId
      )
        fail('access-removed');
      if (project.kind === 'COWORK' && project.location === 'LOCAL') {
        if (project.instance?.state === 'READY') {
          const indexed = (await deps.readItems()).some(
            (item) =>
              item.owner?.type === 'organization' &&
              item.owner.projectId === projectId &&
              item.owner.organizationId === organizationId,
          );
          if (indexed) {
            emit(projectId, 'ready', COPY.ready, {
              instanceId: project.instance.id,
            });
            return;
          }
        }
        attempt.promoted = true;
        emit(
          projectId,
          'materializing',
          'Creating the project on this computer',
        );
        const result = await deps.cowork.setUp({
          organizationId,
          projectId,
          name: project.name,
        });
        if (typeof project.privateMemory === 'boolean') {
          const item = (await deps.readItems()).find(
            (row) =>
              row.owner?.type === 'organization' &&
              row.owner.organizationId === organizationId &&
              row.owner.projectId === projectId,
          );
          if (!item)
            throw new Error('Created organization cowork workspace missing');
          await deps.workspace.applyManagedPrivateMemory({
            workspaceId: item.id,
            organizationId,
            projectId,
            privateMemory: project.privateMemory,
          });
        }
        await deps.catalog.refresh(access.context, { force: true });
        emit(projectId, 'ready', COPY.ready, {
          instanceId: result.instanceId,
        });
        return;
      }
      const multiRepo = project.topology === 'multi-repo';
      if (
        multiRepo &&
        (!isOrgProjectCatalogSetupSupported(project) ||
          !deps.git.initializeRoot ||
          !deps.workspace.createBoundMultiRepoWorkspace)
      )
        fail('unsupported-multi-repo');
      if (
        project.kind !== 'CODE' ||
        project.location !== 'LOCAL' ||
        !project.repository
      )
        fail('unsupported-location');
      let staleReadyInstanceId: string | undefined;
      const provenUnbound = async (): Promise<boolean> => {
        const index = await deps.readItemsSnapshot();
        return (
          (index.authority === 'ok' || index.authority === 'absent') &&
          !index.items.some(
            (item) =>
              item.owner?.type === 'organization' &&
              item.owner.projectId === projectId &&
              item.owner.organizationId === organizationId,
          )
        );
      };
      if (project.instance?.state === 'READY') {
        if (!(await provenUnbound())) {
          emit(projectId, 'ready', COPY.ready, {
            instanceId: project.instance.id,
          });
          return;
        }
        staleReadyInstanceId = project.instance.id;
      }
      const already = (await deps.readItems()).find(
        (item) =>
          item.owner?.type === 'organization' &&
          item.owner.projectId === projectId &&
          item.owner.organizationId === organizationId,
      );
      if (already) {
        const previous = saved.find(
          (entry) =>
            entry.projectId === projectId &&
            ['failed', 'cancelled'].includes(entry.phase),
        );
        emit(
          projectId,
          'failed',
          previous?.errorCode === 'superseded'
            ? COPY.superseded
            : 'This project is already a workspace',
          previous,
          null,
          previous?.errorCode === 'superseded'
            ? 'superseded'
            : 'project-already-bound',
        );
        return;
      }
      const preferences = await deps.preferences();
      const root = await validateRoot(destinationRoot);
      abort();
      const repoName = multiRepo
        ? `shared-project-${project.id.replace(/-/g, '').slice(0, 12)}`
        : project.repository.name.replace(/^\./, '_');
      const separate = await deps.hasPersonalRelationship(projectId);
      abort();
      const url = buildOrgProjectCloneUrl(
        project.repository,
        preferences.orgProjectCloneProtocol ?? 'https',
        deps.cloneBase,
      );
      const deviceId = await deps.resolveDeviceId();
      const installationGeneration =
        await deps.readInstallationGeneration(deviceId);
      const identity = await attemptNonce(
        projectId,
        deps.workspace.buildLocalWorkspaceId(repoName, await deps.readItems()),
      );
      const { nonce, localWorkspaceId } = identity;
      const idempotencyKey = key(access.accountId, deviceId, projectId, nonce);
      const current = await deps.access();
      if (
        current.accountId !== access.accountId ||
        (!attempt.scope &&
          (current.context.kind !== 'organization' ||
            current.context.organizationId !==
              access.context.organizationId)) ||
        !current.enabled ||
        !current.capabilities.includes('org-projects-v1')
      )
        fail('access-removed');
      abort();
      if (staleReadyInstanceId !== undefined) {
        if (!(await provenUnbound())) {
          emit(projectId, 'ready', COPY.ready, {
            instanceId: staleReadyInstanceId,
          });
          return;
        }
        await deps.cloud.detach(staleReadyInstanceId).catch((error): void => {
          if (!isInstanceAlreadyReleased(error)) throw error;
        });
        await deps.catalog
          .refresh(access.context, { force: true })
          .catch((): void => {});
        abort();
      }
      attempt.claimSent = true;
      const claim = await deps.cloud.claim(projectId, {
        deviceId,
        installationGeneration,
        localWorkspaceId,
        idempotencyKey,
        ...(multiRepo
          ? {
              materializationVersion: 1 as const,
              expectedDefinitionRevision: project.revision,
            }
          : {}),
      });
      attempt.claimed = claim.instanceId;
      if (multiRepo)
        attempt.sharedClaim = {
          operationId: claim.operationId,
          fencingGeneration: claim.fencingGeneration,
        };
      let finalPath = join(root, repoName);
      let destinationEscapes = false;
      if (separate || (await exists(finalPath))) {
        destinationEscapes =
          (await exists(finalPath)) &&
          inside(root, await realpath(finalPath)) === false;
        finalPath = join(
          root,
          `${repoName}-${claim.instanceId.replace(/-/g, '').slice(0, 6).toLowerCase()}`,
        );
      }
      const journalId = randomUUID();
      const baseJournal = {
        version: 1 as const,
        journalId,
        projectId,
        organizationId: access.context.organizationId,
        instanceId: claim.instanceId,
        operationId: claim.operationId,
        idempotencyKey,
        attemptNonce: nonce,
        fencingGeneration: claim.fencingGeneration,
        localWorkspaceId,
        destinationRoot: root,
        finalPath,
        stagingPath: join(root, `.canopy-setup-${journalId}`),
        phase: 'claimed' as const,
        updatedAt: deps.now(),
      };
      const journal: SetupJournal =
        multiRepo &&
        hasCompleteOrgProjectRepositories(project) &&
        project.repositories
          ? {
              ...baseJournal,
              version: 2,
              accountId: access.accountId,
              deviceId,
              installationGeneration,
              definitionRevision: project.revision,
              projectName: project.name,
              repositories: multiRepoSetupRepositories(project.repositories),
            }
          : baseJournal;
      if (!normalizeSetupJournal(journal))
        throw new Error('Invalid setup claim');
      attempt.journal = journal;
      attempt.claimed = undefined;
      await checkpoint(journal, 'claimed');
      if (destinationEscapes)
        throw new SetupError(
          'invalid-destination',
          'Destination escapes the selected folder',
        );
      if (
        hostPlatformOperatingSystem() === 'win32' &&
        (finalPath.length >= 240 ||
          (journal.version === 2 &&
            journal.repositories.some(
              (entry) => join(finalPath, entry.relativePath).length >= 240,
            )))
      )
        throw new SetupError(
          'invalid-destination',
          'Destination path is too long',
        );
      if ((await exists(finalPath)) || (await exists(journal.stagingPath)))
        throw new SetupError(
          'destination-exists',
          'The setup destination already exists',
        );
      abort();
      await checkpoint(journal, 'cloning');
      abort();
      await mkdir(journal.stagingPath);
      attempt.ownsStaging = true;
      const message =
        (preferences.orgProjectCloneProtocol ?? 'https') === 'https' &&
        (await deps.resolveTokenSource()) === 'none'
          ? COPY.credentials
          : COPY.materializing;
      emit(projectId, 'materializing', message, journal);
      abort();
      try {
        if (journal.version === 2) {
          await cloneMultiRepo(
            journal,
            attempt,
            preferences.orgProjectCloneProtocol ?? 'https',
          );
        } else
          await deps.git.clone(url, journal.stagingPath, {
            signal,
            onProgress: (percent): void => {
              if (!signal.aborted)
                emit(
                  projectId,
                  'materializing',
                  COPY.materializing,
                  journal,
                  Math.min(100, Math.max(0, percent)),
                );
            },
          });
      } catch (error) {
        if (
          classifyGitHubAuthFailure(url, error) === 'github_not_authenticated'
        )
          fail('github-not-authenticated');
        const stderr =
          error instanceof Error &&
          'stderr' in error &&
          typeof error.stderr === 'string'
            ? error.stderr
            : error instanceof Error
              ? error.message
              : '';
        if (
          /could not read Username|Authentication failed|Permission denied|Repository not found|403|401/i.test(
            stderr,
          )
        )
          fail('needs-credentials');
        throw new SetupError('clone-failed', 'Could not clone the repository');
      }
      abort();
      await rejectUnsafeManifest(journal.stagingPath);
      if (
        journal.version === 1 &&
        hasManifestRepos(await readCanopyJson(journal.stagingPath))
      )
        fail('unsupported-topology');
      await checkpoint(journal, 'validated');
      await checkAccess(journal);
      if (journal.version === 2) await renewMultiRepoClaim(journal);
      abort();
      if (
        (await realpath(root)) !== root ||
        !inside(root, await realpath(journal.stagingPath)) ||
        (await exists(finalPath))
      )
        throw new SetupError(
          'invalid-destination',
          'The setup destination changed',
        );
      abort();
      attempt.promoted = true;
      await checkpoint(journal, 'promoted');
      await rename(journal.stagingPath, finalPath);
      attempt.renamed = true;
      await checkpoint(journal, 'bound');
      attempt.bindStarted = true;
      try {
        await bindCheckout(journal, finalPath);
      } catch (error) {
        if (
          error instanceof WorkspaceIdentityInUseError ||
          (error instanceof SetupError &&
            error.code === 'project-already-bound')
        )
          attempt.bindStarted = false;
        throw error;
      }
      await finish(journal, attempt);
    } catch (error) {
      await reportFailure(projectId, attempt, error);
    }
  }

  async function adopt(
    input: {
      projectId: string;
      organizationId: string;
      path: string;
      preferredName: string;
    },
    options: { createdRepo?: boolean },
    attempt: Attempt,
  ): Promise<{ localWorkspaceId: string }> {
    const organizationId = input.organizationId.toLowerCase();
    const access = await deps.access();
    if (
      access.context.kind !== 'organization' ||
      access.context.organizationId !== organizationId ||
      !access.accountId ||
      !access.enabled ||
      !access.capabilities.includes('org-projects-v1') ||
      !access.capabilities.includes('org-member-code-projects-v1')
    )
      fail('access-removed');
    const path = await realpath(input.path);
    const snapshot = await deps.catalog.refresh(
      { kind: 'organization', organizationId },
      { force: true },
    );
    if (snapshot.error === 'offline')
      throw new SetupError(
        'offline',
        'Project access could not be checked while offline',
      );
    const catalog =
      snapshot.stale || snapshot.error
        ? []
        : snapshot.projects.filter(
            (row) => row.organizationId === organizationId,
          );
    const project = catalog.find((row) => row.id === input.projectId);
    if (
      !project ||
      project.state !== 'ACTIVE' ||
      project.kind !== 'CODE' ||
      project.location !== 'LOCAL' ||
      !project.capabilities.use
    )
      fail('access-removed');
    const preferredName = input.preferredName.trim() || project.name;
    let remoteUrl: string | null;
    try {
      remoteUrl = await deps.workspace.readRemoteUrl(path);
    } catch {
      throw new SetupError(
        'repository-unavailable',
        'The repository could not be checked',
      );
    }
    if (project.repository) {
      if (
        !computeRelationships(catalog, [
          {
            id: 'adopted-checkout',
            type: 'single-repo',
            remoteUrl,
          },
        ]).some((relationship) => relationship.projectId === project.id)
      )
        throw new SetupError(
          'repository-mismatch',
          'The folder does not match this project',
        );
    } else {
      const normalized =
        remoteUrl === null ? null : normalizeRemoteUrl(remoteUrl, true);
      if (normalized?.startsWith('github.com/') === true)
        throw new SetupError(
          'repository-mismatch',
          'The folder does not match this project',
        );
    }
    if (
      (await deps.readItems()).some(
        (item) =>
          item.owner?.type === 'organization' &&
          item.owner.organizationId === organizationId &&
          item.owner.projectId === project.id,
      )
    )
      throw new SetupError(
        'project-already-bound',
        'This project is already a workspace',
      );
    const { found } = await journals();
    const pending = found.find(
      (journal) =>
        journal.projectId === project.id &&
        !['failed', 'cancelled'].includes(journal.phase),
    );
    if (pending) await retire(pending);
    const proposedWorkspaceId = deps.workspace.buildLocalWorkspaceId(
      project.repository?.name ?? preferredName,
      await deps.readItems(),
    );
    let identity = await attemptNonce(project.id, proposedWorkspaceId);
    if (identity.localWorkspaceId !== proposedWorkspaceId) {
      await rotateAttemptNonce(project.id);
      identity = await attemptNonce(project.id, proposedWorkspaceId);
    }
    const deviceId = await deps.resolveDeviceId();
    const installationGeneration =
      await deps.readInstallationGeneration(deviceId);
    const idempotencyKey = key(
      access.accountId,
      deviceId,
      project.id,
      identity.nonce,
    );
    const current = await deps.access();
    if (
      current.accountId !== access.accountId ||
      current.context.kind !== 'organization' ||
      current.context.organizationId !== organizationId ||
      !current.enabled ||
      !current.capabilities.includes('org-projects-v1') ||
      !current.capabilities.includes('org-member-code-projects-v1')
    )
      fail('access-removed');
    attempt.claimSent = true;
    const claimed = await deps.cloud.claim(project.id, {
      deviceId,
      installationGeneration,
      localWorkspaceId: identity.localWorkspaceId,
      idempotencyKey,
    });
    attempt.claimed = claimed.instanceId;
    const finalPath = resolve(path);
    const destinationRoot = dirname(finalPath);
    const journalId = randomUUID();
    const journal: SetupJournal = {
      version: 1,
      journalId,
      projectId: project.id,
      organizationId,
      instanceId: claimed.instanceId,
      operationId: claimed.operationId,
      idempotencyKey,
      attemptNonce: identity.nonce,
      fencingGeneration: claimed.fencingGeneration,
      localWorkspaceId: identity.localWorkspaceId,
      destinationRoot,
      finalPath,
      stagingPath: join(destinationRoot, `.canopy-setup-${journalId}`),
      phase: 'claimed',
      updatedAt: deps.now(),
      adoption: options.createdRepo === true ? { createdRepo: true } : {},
    };
    if (!normalizeSetupJournal(journal))
      throw new Error('Invalid adoption claim');
    attempt.journal = journal;
    attempt.claimed = undefined;
    await checkpoint(journal, 'claimed');
    await checkpoint(journal, 'bound');
    attempt.bindStarted = true;
    await bindCheckout(journal, finalPath, preferredName);
    await finish(journal, attempt);
    return { localWorkspaceId: journal.localWorkspaceId };
  }

  async function convert(
    request: OrgProjectConvertWorkspaceRequest,
    attempt: Attempt,
    options: OrgProjectConversionOptions,
  ): Promise<Extract<OrgProjectConversionResult, { ok: true }>> {
    const { workspaceId, projectId } = request;
    const organizationId = request.organizationId.toLowerCase();
    attempt.credentialContext = options.credentialContext;
    const access = await deps.access();
    attempt.beforeMutation =
      options.beforeMutation ??
      (options.automatic && deps.automaticConversionAllowed
        ? async (): Promise<void> => {
            if (
              !(await deps.automaticConversionAllowed?.(
                organizationId,
                access.accountId,
              ))
            )
              refuse('disabled');
          }
        : undefined);
    if (
      !access.enabled ||
      !access.accountId ||
      !access.capabilities.includes('org-projects-v1') ||
      (options.memberCreated === true &&
        !access.capabilities.includes('org-member-code-projects-v1'))
    )
      refuse('disabled');
    const items = await deps.readItems();
    const item = items.find((candidate) => candidate.id === workspaceId);
    if (!item) refuse('workspace-not-found');
    if (item.type !== 'single-repo') refuse('unsupported-workspace');
    const read = await deps.workspace.readOwnership(workspaceId);
    if (read.authority === 'absent') refuse('workspace-not-found');
    if (read.authority !== 'ok') refuse('workspace-unreadable');
    if (read.type !== 'single-repo') refuse('unsupported-workspace');
    if (read.owner !== undefined) refuse('not-personal');
    if (options.automatic === true && read.ownershipTransfer !== undefined)
      refuse('previously-converted');
    if (
      items.some(
        (other) =>
          other.owner?.type === 'organization' &&
          other.owner.organizationId === organizationId &&
          other.owner.projectId === projectId,
      )
    )
      refuse('project-already-bound');
    const snapshot = await deps.catalog.refresh(
      { kind: 'organization', organizationId },
      { force: true },
    );
    if (snapshot.error === 'offline') refuse('offline');
    const catalog =
      snapshot.stale || snapshot.error
        ? []
        : snapshot.projects.filter(
            (row) => row.organizationId === organizationId,
          );
    const project = catalog.find((row) => row.id === projectId);
    if (
      !project ||
      project.state !== 'ACTIVE' ||
      !project.capabilities.use ||
      project.kind !== 'CODE' ||
      project.location !== 'LOCAL' ||
      project.topology === 'multi-repo' ||
      (project.repository === null &&
        !(
          options.memberCreated === true &&
          project.memberOwned &&
          project.visibility === 'private' &&
          project.capabilities.administer &&
          project.instance === null
        ))
    )
      refuse('project-unavailable');
    let remoteUrl: string | null;
    try {
      remoteUrl = await deps.workspace.readRemoteUrl(item.repoPath);
    } catch {
      refuse('repository-unavailable');
    }
    if (project.repository) {
      if (
        !computeRelationships(catalog, [
          { id: workspaceId, type: 'single-repo', remoteUrl },
        ]).some((relationship) => relationship.projectId === projectId)
      )
        refuse('repository-mismatch');
    } else {
      const normalized =
        remoteUrl === null ? null : normalizeRemoteUrl(remoteUrl, true);
      if (normalized?.startsWith('github.com/') === true)
        refuse('repository-mismatch');
    }
    if (
      options.automatic &&
      deps.automaticConversionAllowed &&
      !(await deps.automaticConversionAllowed(organizationId, access.accountId))
    )
      refuse('disabled');
    return bindInPlace({
      attempt,
      accountId: access.accountId,
      workspaceId,
      organizationId,
      projectId,
      type: 'single-repo',
      checkoutPath: item.repoPath,
      previousTransfer: read.ownershipTransfer,
      memberCreated: options.memberCreated,
      beforeMutation: attempt.beforeMutation,
      assertCanStart: options.assertCanStart,
      privateMemory: project.privateMemory,
    });
  }
  async function convertMulti(
    request: OrgProjectConvertMultiRepoWorkspaceRequest,
    attempt: Attempt,
    options: OrgProjectConversionOptions,
    claimProject: (projectId: string) => void,
  ): Promise<Extract<OrgProjectConversionResult, { ok: true }>> {
    const { workspaceId } = request;
    const organizationId = request.organizationId.toLowerCase();
    attempt.credentialContext = options.credentialContext;
    const access = await deps.access();
    attempt.beforeMutation =
      options.beforeMutation ??
      (options.automatic && deps.automaticConversionAllowed
        ? async (): Promise<void> => {
            if (
              !(await deps.automaticConversionAllowed?.(
                organizationId,
                access.accountId,
              ))
            )
              refuse('disabled');
          }
        : undefined);
    if (
      !access.enabled ||
      !access.accountId ||
      !access.capabilities.includes('org-projects-v1')
    )
      refuse('disabled');
    const items = await deps.readItems();
    const item = items.find((candidate) => candidate.id === workspaceId);
    if (!item) refuse('workspace-not-found');
    if (item.type !== 'multi-repo') refuse('unsupported-workspace');
    const read = await deps.workspace.readOwnership(workspaceId);
    if (read.authority === 'absent') refuse('workspace-not-found');
    if (read.authority !== 'ok') refuse('workspace-unreadable');
    if (read.type !== 'multi-repo') refuse('unsupported-workspace');
    if (read.owner !== undefined) refuse('not-personal');
    if (options.automatic === true && read.ownershipTransfer !== undefined)
      refuse('previously-converted');
    if (options.automatic === true && isRetiredTemporaryWorkspace(item))
      refuse('unsupported-workspace');
    const checkouts = multiRepoCheckouts(item);
    const [firstCheckout] = checkouts;
    if (firstCheckout === undefined) refuse('unsupported-workspace');
    const remoteUrls: string[] = [];
    for (const checkout of checkouts) {
      let remoteUrl: string | null;
      try {
        remoteUrl = await deps.workspace.readRemoteUrl(checkout);
      } catch {
        refuse('repository-unavailable');
      }
      if (remoteUrl !== null) remoteUrls.push(remoteUrl);
    }
    const memberCreatedEmpty =
      options.memberCreated === true && remoteUrls.length === 0;
    if (remoteUrls.length === 0 && !memberCreatedEmpty)
      refuse('unsupported-workspace');
    const repositoryProjectIds: string[] = [];
    const snapshot = memberCreatedEmpty
      ? null
      : await deps.catalog.refresh(
          { kind: 'organization', organizationId },
          { force: true },
        );
    if (snapshot?.error === 'offline') refuse('offline');
    if (snapshot && (snapshot.stale || snapshot.error))
      refuse('project-unavailable');
    const catalog = (snapshot?.projects ?? []).filter(
      (row) => row.organizationId === organizationId,
    );
    for (const remoteUrl of remoteUrls) {
      const [holder] = computeRelationships(catalog, [
        { id: workspaceId, type: 'single-repo', remoteUrl },
      ])
        .flatMap((relationship): OrgProjectSummary[] =>
          catalog.filter(
            (row): boolean =>
              row.id === relationship.projectId &&
              holdsOrganizationRepository(row),
          ),
        )
        .map((row): string => row.id)
        .sort((left, right): number => left.localeCompare(right));
      if (holder === undefined) {
        if (options.memberCreated === true) refuse('repository-mismatch');
        continue;
      }
      if (!repositoryProjectIds.includes(holder))
        repositoryProjectIds.push(holder);
    }
    if (repositoryProjectIds.length === 0 && !memberCreatedEmpty)
      refuse('repository-mismatch');
    let project: OrgProjectSummary;
    await options.beforeMutation?.();
    if (
      options.automatic &&
      deps.automaticConversionAllowed &&
      !(await deps.automaticConversionAllowed(organizationId, access.accountId))
    )
      refuse('disabled');
    options.assertCanStart?.();
    try {
      project = await deps.cloud.createMemberMultiRepoProject(
        {
          organizationId,
          name:
            item.name.trim().slice(0, ORG_PROJECT_LIMITS.nameLength) ||
            workspaceId,
          localWorkspaceId: workspaceId,
          repositoryProjectIds,
          ...(options.privateMemory !== undefined
            ? { privateMemory: options.privateMemory }
            : {}),
        },
        ...(attempt.credentialContext ? [attempt.credentialContext] : []),
      );
    } catch (error) {
      refuse(memberProjectRefusal(error));
    }
    await options.onMemberCreated?.(project.id);
    if (
      project.organizationId?.toLowerCase() !== organizationId ||
      (options.privateMemory === true && project.privateMemory !== true) ||
      project.kind !== 'CODE' ||
      project.location !== 'LOCAL' ||
      project.topology !== 'multi-repo' ||
      project.state !== 'ACTIVE' ||
      !project.capabilities.use
    )
      refuse('project-unavailable');
    const projectId = project.id;
    if (
      items.some(
        (other) =>
          other.owner?.type === 'organization' &&
          other.owner.organizationId === organizationId &&
          other.owner.projectId === projectId,
      )
    )
      refuse('project-already-bound');
    claimProject(projectId);
    if (
      options.automatic &&
      deps.automaticConversionAllowed &&
      !(await deps.automaticConversionAllowed(organizationId, access.accountId))
    )
      refuse('disabled');
    return bindInPlace({
      attempt,
      accountId: access.accountId,
      workspaceId,
      organizationId,
      projectId,
      type: 'multi-repo',
      checkoutPath: firstCheckout,
      previousTransfer: read.ownershipTransfer,
      privateMemory: project.privateMemory,
      ...(options.memberCreated === true ? { memberCreated: true } : {}),
      beforeMutation: attempt.beforeMutation,
    });
  }
  async function convertCowork(
    request: OrgProjectConvertCoworkWorkspaceRequest,
    attempt: Attempt,
    claimProject: (projectId: string) => void,
    created: (projectId: string) => void,
    assertCanStart?: () => void,
  ): Promise<Extract<OrgProjectConversionResult, { ok: true }>> {
    const { workspaceId } = request;
    const organizationId = request.organizationId.toLowerCase();
    const access = await deps.access();
    if (
      !access.enabled ||
      !access.accountId ||
      !access.capabilities.includes('org-projects-v1')
    )
      refuse('disabled');
    const items = await deps.readItems();
    const item = items.find((candidate) => candidate.id === workspaceId);
    if (!item) refuse('workspace-not-found');
    if (item.type !== 'cowork' || isDefaultCoworkWorkspaceId(item.id))
      refuse('unsupported-workspace');
    const read = await deps.workspace.readOwnership(workspaceId);
    if (read.authority === 'absent') refuse('workspace-not-found');
    if (read.authority !== 'ok') refuse('workspace-unreadable');
    if (read.type !== 'cowork') refuse('unsupported-workspace');
    if (read.owner !== undefined) refuse('not-personal');
    const name =
      item.name.trim().slice(0, ORG_PROJECT_LIMITS.nameLength) || workspaceId;
    let project: OrgProjectSummary;
    assertCanStart?.();
    try {
      project = await deps.cloud.createMemberCoworkProject({
        organizationId,
        creationKey: createHash('sha256')
          .update(
            JSON.stringify([
              'cowork-move',
              workspaceId,
              read.ownershipTransfer?.convertedAt ?? '',
              name,
              false,
            ]),
          )
          .digest('hex'),
        kind: 'COWORK',
        name,
      });
    } catch (error) {
      refuse(memberProjectRefusal(error));
    }
    const projectId = project.id;
    created(projectId);
    if (
      project.organizationId?.toLowerCase() !== organizationId ||
      project.kind !== 'COWORK' ||
      project.purpose !== 'project' ||
      project.location !== 'LOCAL' ||
      project.state !== 'ACTIVE' ||
      !project.capabilities.use
    )
      refuse('project-unavailable');
    if (
      items.some(
        (other) =>
          other.owner?.type === 'organization' &&
          other.owner.organizationId === organizationId &&
          other.owner.projectId === projectId,
      )
    )
      refuse('project-already-bound');
    claimProject(projectId);
    return bindInPlace({
      attempt,
      accountId: access.accountId,
      workspaceId,
      organizationId,
      projectId,
      type: 'cowork',
      checkoutPath: deps.paths.coworkRootDir(item.id, item.externalPath),
      previousTransfer: read.ownershipTransfer,
      privateMemory: project.privateMemory,
    });
  }
  async function bindInPlace(input: {
    attempt: Attempt;
    accountId: string;
    workspaceId: string;
    organizationId: string;
    projectId: string;
    type: 'single-repo' | 'multi-repo' | 'cowork';
    checkoutPath: string;
    previousTransfer: WorkspaceOwnershipTransfer | undefined;
    memberCreated?: boolean;
    privateMemory?: boolean;
    beforeMutation?: () => Promise<void>;
    assertCanStart?: () => void;
  }): Promise<Extract<OrgProjectConversionResult, { ok: true }>> {
    const { attempt, workspaceId, organizationId, projectId } = input;
    let { assertCanStart } = input;
    const { found } = await journals();
    const pending = found.find(
      (journal) =>
        journal.projectId === projectId &&
        !['failed', 'cancelled'].includes(journal.phase),
    );
    if (pending) {
      assertCanStart?.();
      assertCanStart = undefined;
      await retire(pending);
    }
    const deviceId = await deps.resolveDeviceId();
    const installationGeneration =
      await deps.readInstallationGeneration(deviceId);
    let identity = await attemptNonce(projectId, workspaceId);
    if (identity.localWorkspaceId !== workspaceId) {
      await rotateAttemptNonce(projectId);
      identity = await attemptNonce(projectId, workspaceId);
    }
    const idempotencyKey = key(
      input.accountId,
      deviceId,
      projectId,
      identity.nonce,
    );
    const current = await deps.access();
    if (
      current.accountId !== input.accountId ||
      !current.enabled ||
      !current.capabilities.includes('org-projects-v1') ||
      (input.memberCreated === true &&
        !current.capabilities.includes('org-member-code-projects-v1'))
    )
      refuse('disabled');
    await input.beforeMutation?.();
    assertCanStart?.();
    attempt.claimSent = true;
    const claimed = await deps.cloud.claim(
      projectId,
      {
        deviceId,
        installationGeneration,
        localWorkspaceId: workspaceId,
        idempotencyKey,
      },
      ...(attempt.credentialContext ? [attempt.credentialContext] : []),
    );
    attempt.claimed = claimed.instanceId;
    const finalPath = resolve(input.checkoutPath);
    const destinationRoot = dirname(finalPath);
    const journalId = randomUUID();
    const journal: SetupJournal = {
      version: 1,
      journalId,
      projectId,
      organizationId,
      instanceId: claimed.instanceId,
      operationId: claimed.operationId,
      idempotencyKey,
      attemptNonce: identity.nonce,
      fencingGeneration: claimed.fencingGeneration,
      localWorkspaceId: workspaceId,
      destinationRoot,
      finalPath,
      stagingPath: join(destinationRoot, `.canopy-setup-${journalId}`),
      phase: 'claimed',
      updatedAt: deps.now(),
      conversion:
        input.previousTransfer === undefined
          ? {}
          : { previousOwnershipTransfer: input.previousTransfer },
    };
    if (!normalizeSetupJournal(journal))
      throw new Error('Invalid conversion claim');
    attempt.journal = journal;
    attempt.claimed = undefined;
    await checkpoint(journal, 'claimed');
    const owner = setupOwner(journal);
    const ownershipTransfer: WorkspaceOwnershipTransfer = {
      version: 1,
      previousOwner: { type: 'personal' },
      organizationId,
      projectId,
      convertedAt: deps.now(),
    };
    await checkpoint(journal, 'bound');
    await input.beforeMutation?.();
    attempt.bindStarted = true;
    const bound = await deps.workspace.updateOwnership(
      workspaceId,
      (now): WorkspaceOwnership | null =>
        now.type === input.type &&
        now.owner === undefined &&
        sameTransfer(now.ownershipTransfer, input.previousTransfer)
          ? { owner, ownershipTransfer }
          : null,
    );
    if (bound !== 'written') {
      attempt.bindStarted = false;
      refuse(
        bound === 'declined'
          ? 'not-personal'
          : bound === 'absent'
            ? 'workspace-not-found'
            : 'workspace-unreadable',
      );
    }
    if (typeof input.privateMemory === 'boolean') {
      await deps.workspace.applyManagedPrivateMemory({
        workspaceId,
        organizationId,
        projectId,
        privateMemory: input.privateMemory,
      });
    }
    await finish(journal, attempt);
    return { ok: true, workspaceId, owner, ownershipTransfer };
  }
  async function journals(): Promise<{
    found: SetupJournal[];
    unreadable: string[];
  }> {
    const dir = deps.paths.setupsDir();
    const files = await readdir(dir).catch((error: unknown): string[] => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return [];
      throw error;
    });
    const found: SetupJournal[] = [];
    const unreadable: string[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const path = join(dir, file);
      let text: string;
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.size > 131072) {
          unreadable.push(file);
          continue;
        }
        text = await readFile(path, 'utf8');
      } catch {
        unreadable.push(file);
        continue;
      }
      try {
        const journal = normalizeSetupJournal(JSON.parse(text));
        if (journal && file === `${journal.journalId}.json`)
          found.push(journal);
        else if (file !== NONCES) unreadable.push(file);
      } catch {
        if (file !== NONCES) unreadable.push(file);
      }
    }
    return { found, unreadable };
  }
  async function retire(journal: SetupJournal): Promise<void> {
    if (journal.version === 2) return;
    if (journal.copy !== undefined && journal.phase !== 'done') {
      await retireCopy(journal, journal.copy);
      return;
    }
    const reached = journal.phase;
    const converting = journal.conversion !== undefined && reached !== 'done';
    const adopting = journal.adoption !== undefined && reached !== 'done';
    if (adopting && reached === 'completing') return;
    const adoptionNeedsRollback = adopting && reached !== 'completing';
    if (converting && !(await restorePersonal(journal)))
      throw new Error('conversion could not be rolled back');
    if (
      adoptionNeedsRollback &&
      !(await deps.workspace.removeBoundWorkspace(
        journal.localWorkspaceId,
        journal.instanceId,
      ))
    )
      throw new Error('adoption could not be rolled back');
    await rotateAttemptNonce(journal.projectId);
    if (reached !== 'done') await checkpoint(journal, 'failed', 'interrupted');
    if (
      converting ||
      adoptionNeedsRollback ||
      !['completing', 'done'].includes(reached)
    )
      await deps.cloud.detach(journal.instanceId).catch((): void => {});
    await rm(join(deps.paths.setupsDir(), `${journal.journalId}.json`), {
      force: true,
    });
  }
  async function removeCopyRoot(
    journal: SetupJournalV1,
    copy: NonNullable<SetupJournalV1['copy']>,
  ): Promise<void> {
    const root = await realpath(journal.destinationRoot).catch(
      (): null => null,
    );
    if (root !== journal.destinationRoot) return;
    if (!(await exists(journal.finalPath))) return;
    const marker = await readForkCopyRootMarker(journal.finalPath);
    if (
      marker === 'absent' ||
      marker === null ||
      marker.creationKey !== copy.creationKey ||
      marker.published === true
    )
      return;
    const index = await deps.readItemsSnapshot();
    if (
      (index.authority !== 'ok' && index.authority !== 'absent') ||
      !index.everyItemLoaded
    )
      throw new Error('copy root references could not be read');
    const attached = await deps.readIndexedAttachedRepositories();
    if (
      await isForkCopyRootReferenced(journal.finalPath, index.items, attached)
    )
      return;
    await rm(journal.finalPath, { recursive: true, force: true });
  }
  async function retireCopy(
    journal: SetupJournalV1,
    copy: NonNullable<SetupJournalV1['copy']>,
  ): Promise<void> {
    const reached = journal.phase;
    const bound = await copyBoundTo(journal);
    const journalPath = join(
      deps.paths.setupsDir(),
      `${journal.journalId}.json`,
    );
    if (reached === 'completing' || reached === 'reclaiming') {
      if (bound) return;
      await rotateAttemptNonce(journal.projectId);
      await checkpoint(journal, 'failed', 'interrupted');
      await deps.cloud.detach(journal.instanceId).catch((): void => {});
      await rm(journalPath, { force: true });
      return;
    }
    if (
      bound &&
      !(await (deps.workspace.removeBoundCopyWorkspace?.(
        journal.localWorkspaceId,
        journal.instanceId,
      ) ?? Promise.resolve(false)))
    )
      throw new Error('copy could not be rolled back');
    await removeCopyRoot(journal, copy);
    await rotateAttemptNonce(journal.projectId);
    await checkpoint(journal, 'failed', 'interrupted');
    await deps.cloud.detach(journal.instanceId).catch((): void => {});
    await rm(journalPath, { force: true });
  }
  async function sweepFailedCopy(
    journal: SetupJournalV1,
    copy: NonNullable<SetupJournalV1['copy']>,
  ): Promise<void> {
    await removeCopyRoot(journal, copy);
    await rm(join(deps.paths.setupsDir(), `${journal.journalId}.json`), {
      force: true,
    });
  }
  async function moveActivity(
    projectId: string,
    workspaceId: string,
    credentialContext?: CanopyCloudCredentialContext,
  ): Promise<void> {
    await deps.cloud
      .moveActivity(
        projectId,
        { localWorkspaceId: workspaceId },
        ...(credentialContext ? [credentialContext] : []),
      )
      .then(
        (response): void => report(answeredMove(projectId, response)),
        (error: unknown): void => report(failedMove(projectId, error)),
      );
  }
  function report(move: ActivityMoveReport): void {
    try {
      deps.reportActivityMove(move);
    } catch {}
  }
  async function reconcileActivityOwnership(): Promise<void> {
    const access = await deps.access();
    if (
      !access.enabled ||
      !access.accountId ||
      !access.capabilities.includes('org-projects-v1')
    )
      return;
    const { accountId } = access;
    const repaired = await deps.activityRepair.ledger.read(accountId);
    for (const item of await deps.readItems()) {
      if (
        changingWorkspaces.has(item.id) ||
        (item.owner?.type === 'organization' &&
          attempts.has(item.owner.projectId))
      )
        continue;
      const read = await deps.workspace.readOwnership(item.id);
      if (read.authority !== 'ok') continue;
      const target = activityRepairTarget(read);
      if (target === null) continue;
      if (target.kind === 'converted') {
        await moveActivity(target.projectId, item.id);
        continue;
      }
      if (repaired[item.id]?.target === target.key) continue;
      const record = (outcome: string): Promise<void> =>
        deps.activityRepair.ledger.record(accountId, item.id, {
          target: target.key,
          outcome,
          at: deps.now(),
        });
      if (target.kind === 'organization') {
        const sharing = await deps.activityRepair.sharingFor(
          target.organizationId,
        );
        if (sharing === null) continue;
        const decision = resolveActivityRepairSharing(sharing);
        if (!decision.share) {
          await record('kept-private');
          continue;
        }
        await deps.cloud
          .moveActivity(target.projectId, {
            localWorkspaceId: item.id,
            withheldKinds: decision.withheldKinds,
          })
          .then(
            (response) => {
              report(answeredMove(target.projectId, response));
              return record(repairOutcome(response));
            },
            (error: unknown) => {
              report(failedMove(target.projectId, error));
              return recordFailure(error, record);
            },
          );
        continue;
      }
      await deps.cloud
        .returnPersonalActivity({ localWorkspaceId: item.id })
        .then(
          (response) => record(repairOutcome(response)),
          (error: unknown) => recordFailure(error, record),
        );
    }
  }
  async function sweep(): Promise<void> {
    const failures: unknown[] = [];
    await sweepJournals(failures);
    await reconcileActivityOwnership().catch((): void => {});
    if (failures.length > 0)
      throw new Error(
        `${failures.length} interrupted setup(s) could not be retired: ${failures
          .map((error) => (error instanceof Error ? error.message : 'unknown'))
          .join('; ')}`,
      );
  }
  async function sweepJournals(failures: unknown[]): Promise<void> {
    const { found, unreadable } = await journals();
    for (const file of unreadable)
      failures.push(new Error(`journal ${file} could not be read`));
    for (const journal of found) {
      if (attempts.has(journal.projectId)) continue;
      if (
        journal.version === 1 &&
        journal.copy !== undefined &&
        journal.phase === 'failed'
      ) {
        await sweepFailedCopy(journal, journal.copy).catch(
          (error: unknown): void => {
            failures.push(error);
          },
        );
        continue;
      }
      if (['failed', 'cancelled'].includes(journal.phase)) continue;
      await (
        resumable(journal) ? resumeInterrupted(journal) : retire(journal)
      ).catch((error: unknown): void => {
        failures.push(error);
      });
    }
  }
  function newAdoptionAttempt(first: OrgProjectSetupProgress): Attempt {
    return {
      controller: new AbortController(),
      first,
      done: Promise.resolve(),
      promoted: true,
      ownsStaging: false,
      adoption: true,
    };
  }

  async function executeAdoption(
    input: {
      projectId: string;
      organizationId: string;
      path: string;
      preferredName: string;
    },
    options: { createdRepo?: boolean },
    attempt: Attempt,
  ): Promise<{ localWorkspaceId: string }> {
    try {
      return await adopt(input, options, attempt);
    } catch (error) {
      await reportFailure(input.projectId, attempt, error);
      throw new OrgProjectAdoptionError(
        error instanceof SetupError ? error.message : 'Project setup failed',
        attempt.completionSent === true,
      );
    }
  }

  async function runConversion(
    workspaceId: string,
    work: (
      attempt: Attempt,
      claimProject: (projectId: string) => void,
      created: (projectId: string) => void,
    ) => Promise<Extract<OrgProjectConversionResult, { ok: true }>>,
  ): Promise<OrgProjectConversionResult> {
    const attempt: Attempt = {
      controller: new AbortController(),
      first: {
        projectId: '',
        instanceId: null,
        state: 'claiming',
        message: COPY.claiming,
        percent: null,
        updatedAt: deps.now(),
      },
      done: Promise.resolve(),
      promoted: true,
      ownsStaging: false,
      conversion: true,
    };
    const reserved: { projectId?: string; createdProjectId?: string } = {};
    const created = (id: string): void => {
      reserved.createdProjectId = id;
    };
    const claimProject = (id: string): void => {
      if (attempts.has(id)) refuse('busy');
      reserved.projectId = id;
      attempt.first = { ...attempt.first, projectId: id };
      attempts.set(id, attempt);
    };
    changingWorkspaces.add(workspaceId);
    try {
      const result = await work(attempt, claimProject, created);
      emitOwnership({
        workspaceId,
        organizationId: result.owner.organizationId,
        projectId: result.owner.projectId,
        owner: 'organization',
      });
      await rebindBackgroundExecution({
        workspaceId,
        from: { kind: 'personal' },
        to: {
          kind: 'organization',
          organizationId: result.owner.organizationId,
        },
      });
      try {
        await attempt.beforeMutation?.();
      } catch {
        return result;
      }
      await moveActivity(
        result.owner.projectId,
        workspaceId,
        attempt.credentialContext,
      );
      return result;
    } catch (error) {
      const setupCode =
        attempt.claimSent && reserved.projectId !== undefined
          ? await reportFailure(reserved.projectId, attempt, error)
          : '';
      const code = conversionFailureCode(error, setupCode);
      return reserved.createdProjectId === undefined
        ? { ok: false, code }
        : { ok: false, code, organizationProjectId: reserved.createdProjectId };
    } finally {
      if (
        reserved.projectId !== undefined &&
        attempts.get(reserved.projectId) === attempt
      )
        attempts.delete(reserved.projectId);
      changingWorkspaces.delete(workspaceId);
    }
  }
  return {
    startSetup(
      projectId,
      destinationRoot,
      scope,
    ): Promise<OrgProjectSetupProgress> {
      const existing = attempts.get(projectId);
      if (existing) {
        if (
          scope &&
          !matchesScope(existing.scope ?? existing.observationScope, scope)
        )
          return Promise.reject(
            new Error('An attempt is active for another account or desktop'),
          );
        if (existing.quiet === true) {
          existing.quiet = false;
          emit(
            projectId,
            existing.first.state,
            existing.first.message ?? COPY.materializing,
            existing.journal,
          );
        }
        return Promise.resolve(existing.first);
      }
      const first = emit(projectId, 'claiming', COPY.claiming);
      const attempt: Attempt = {
        scope,
        controller: new AbortController(),
        first,
        done: Promise.resolve(),
        promoted: false,
        ownsStaging: false,
      };
      attempts.set(projectId, attempt);
      attempt.done = Promise.resolve()
        .then(() => run(projectId, destinationRoot, attempt))
        .catch((error: unknown): void => {
          emit(
            projectId,
            'failed',
            error instanceof Error
              ? error.message
              : 'Could not save setup progress',
            attempt.journal,
            null,
            'persistence-failed',
          );
        })
        .finally((): void => {
          attempts.delete(projectId);
        });
      return Promise.resolve(first);
    },
    async adoptCheckout(
      input,
      options = {},
    ): Promise<{ localWorkspaceId: string }> {
      if (attempts.has(input.projectId))
        throw new OrgProjectAdoptionError(
          'Project setup is already running',
          false,
        );
      const first = emit(input.projectId, 'claiming', COPY.claiming);
      const attempt = newAdoptionAttempt(first);
      attempts.set(input.projectId, attempt);
      try {
        return await executeAdoption(input, options, attempt);
      } finally {
        attempts.delete(input.projectId);
      }
    },
    setupFromFolder(projectId, path): Promise<OrgProjectSetupProgress> {
      const existing = attempts.get(projectId);
      if (existing) return Promise.resolve(existing.first);
      const first = emit(projectId, 'claiming', COPY.claiming);
      const attempt = newAdoptionAttempt(first);
      attempts.set(projectId, attempt);
      const accessPromise = deps.access();
      attempt.done = accessPromise
        .then((access) => {
          if (access.context.kind !== 'organization') fail('access-removed');
          return executeAdoption(
            {
              projectId,
              organizationId: access.context.organizationId,
              path,
              preferredName: '',
            },
            {},
            attempt,
          );
        })
        .then((): void => undefined)
        .catch((): void => undefined)
        .finally((): void => {
          attempts.delete(projectId);
        });
      return Promise.resolve(first);
    },
    async convertWorkspace(
      request,
      options = {},
    ): Promise<OrgProjectConversionResult> {
      const { projectId, workspaceId } = request;
      if (attempts.has(projectId) || changingWorkspaces.has(workspaceId))
        return { ok: false, code: 'busy' };
      return runConversion(workspaceId, (attempt, claimProject) => {
        claimProject(projectId);
        return convert(request, attempt, options);
      });
    },
    async convertMultiRepoWorkspace(
      request,
      options = {},
    ): Promise<OrgProjectConversionResult> {
      const { workspaceId } = request;
      if (changingWorkspaces.has(workspaceId))
        return { ok: false, code: 'busy' };
      return runConversion(workspaceId, (attempt, claimProject) =>
        convertMulti(request, attempt, options, claimProject),
      );
    },
    async convertCoworkWorkspace(
      request,
      options,
    ): Promise<OrgProjectConversionResult> {
      const { workspaceId } = request;
      if (changingWorkspaces.has(workspaceId))
        return { ok: false, code: 'busy' };
      return runConversion(workspaceId, (attempt, claimProject, created) =>
        convertCowork(
          request,
          attempt,
          claimProject,
          created,
          options?.assertCanStart,
        ),
      );
    },
    onOwnershipChanged(listener): () => void {
      ownershipListeners.add(listener);
      return (): void => {
        ownershipListeners.delete(listener);
      };
    },
    async cancelSetup(projectId, scope): Promise<void> {
      const attempt = attempts.get(projectId);
      if (!attempt) return;
      if (
        scope &&
        !matchesScope(attempt.scope ?? attempt.observationScope, scope)
      )
        throw new Error('An attempt is active for another account or desktop');
      if (attempt.promoted)
        throw new Error('This project is already a workspace');
      attempt.controller.abort();
      await attempt.done;
    },
    sweepInterruptedSetups(): Promise<void> {
      sweeping ??= sweep().finally((): void => {
        sweeping = undefined;
      });
      return sweeping;
    },
    async hasPendingSetup(workspaceId): Promise<boolean> {
      const records = await journals();
      if (records.unreadable.length > 0)
        throw new Error('Setup recovery records are unreadable');
      return records.found.some(
        (journal) =>
          journal.version === 2 &&
          journal.localWorkspaceId === workspaceId &&
          !['done', 'failed', 'cancelled'].includes(journal.phase),
      );
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}
let singleton: OrgProjectMaterialization | undefined;
export function getOrgProjectMaterialization(): OrgProjectMaterialization {
  singleton ??= createOrgProjectMaterialization(createProductionDeps());
  return singleton;
}
import { createProductionDeps } from './org-project-materialization-deps';
