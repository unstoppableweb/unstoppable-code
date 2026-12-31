import type { AppError } from '@canopy/protocol/app-errors';
import type { InstallReceipt } from '@canopy/protocol/install-receipt';
import type {
  PublicCollectionShareSnapshot,
  PublicSkillShareSnapshot,
} from '@canopy/protocol/share-deep-link';
import type {
  AvailableSkill,
  SharedSkillDetail,
  SkillRiskInfo,
} from '@canopy/protocol/skills';
import type {
  SharedItemKind,
  SharedItemSourceKind,
} from '@canopy/protocol/shared-item-subscriptions';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

export interface SkillStoreAtomicWriteOptions {
  encoding?: BufferEncoding;
  durable?: boolean;
  mode?: number;
}

export interface SkillStoreGitHubTreeEntry {
  path: string;
  type: string;
  sha: string;
}

export interface SkillOriginPlan {
  accountId: string;
  destination: string;
  receipt: InstallReceipt;
  previous: InstallReceipt;
}

export interface SkillRemovalBinding {
  accountId: string;
  receipt: InstallReceipt;
}

export type SkillInstallFailureSource =
  | 'skill.install'
  | 'skill.save_custom'
  | 'skill.update';

export interface SkillSharedItemInstallRecord {
  kind: SharedItemKind;
  remoteId: string;
  sourceKind: SharedItemSourceKind;
  contentHash: string | null;
  localId: string;
}

export interface SkillStoreHostPorts {
  dataDir(): string;
  platform(): NodeJS.Platform | null;
  brand(): { readonly internalName: string; readonly displayName: string };
  bundledSkillsDir(): string;
  bundledSkillDir(skillName: string): string;
  logWarn(message: string, context?: unknown): void;
  writeFileAtomically(
    targetPath: string,
    data: string | Uint8Array,
    options?: SkillStoreAtomicWriteOptions,
  ): Promise<void>;
  writeFileAtomicallySync(
    targetPath: string,
    data: string | Uint8Array,
    options?: SkillStoreAtomicWriteOptions,
  ): void;
  syncDirectory(directoryPath: string): Promise<void>;
  syncTreeDurably(root: string): Promise<void>;
  httpsGetBuffer: (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => Promise<Buffer>;
  parseFrontmatter(content: string): Record<string, unknown> | null;
  parseFrontmatterAndBody(raw: string): {
    frontmatter: Record<string, unknown>;
    body: string;
  };
  safeReadText(filePath: string): string | null;
  parseGitHubSource(
    input: string,
  ): { owner: string; repo: string; branch?: string; subPath?: string } | null;
  getCustomSkillNameValidationError(name: string): string | null;
  getSkillFilePathValidationError(filePath: string): string | null;
  getGitHubToken(): Promise<string | null>;
  fetchGitHubTree(
    owner: string,
    repo: string,
    token: string | null,
    branch?: string,
    signal?: AbortSignal,
  ): Promise<{
    tree: SkillStoreGitHubTreeEntry[];
    resolvedBranch: string;
    treeSha: string;
  }>;
  discoverSkillsFromGitHub(
    owner: string,
    repo: string,
    branch?: string,
    subPath?: string,
    signal?: AbortSignal,
  ): Promise<{
    skills: AvailableSkill[];
    resolvedBranch: string;
    hasMarketplace: boolean;
  }>;
  fetchRiskAssessment(
    source: string,
    skillNames: string[],
  ): Promise<Record<string, SkillRiskInfo>>;
  reportInstallFailure(
    error: unknown,
    source: SkillInstallFailureSource,
  ): { appError?: AppError };
  isInstalledSkillSourceId(sourceId: string): boolean;
  getSharedSkill(skillId: string): Promise<SharedSkillDetail>;
  getPublicSkillShareSnapshot(
    externalId: string,
  ): Promise<PublicSkillShareSnapshot>;
  getPublicCollectionShareSnapshot(
    externalId: string,
  ): Promise<PublicCollectionShareSnapshot>;
  skillResourceContextEnabled(): boolean;
  skillContextSnapshot(): Promise<string>;
  assertSkillContextSnapshot(snapshot: string): Promise<void>;
  assertStoredSkillContext(
    localId: string,
    projectId?: string,
    expired?: () => boolean,
    context?: WorkspaceContext,
    signal?: AbortSignal,
  ): Promise<void>;
  getSharedSkillInstallIds(
    remoteId: string,
    primaryOnly?: boolean,
  ): Promise<Set<string>>;
  recordSharedSkillInstall(
    detail: SharedSkillDetail,
    localId: string,
    localContentHash?: string,
    contextSnapshot?: string,
    role?: 'primary' | 'dependency',
  ): Promise<(() => Promise<void>) | undefined>;
  prepareSkillUninstall(
    localId: string,
    context?: WorkspaceContext,
  ): Promise<SkillRemovalBinding | null>;
  recordSkillRemoval(
    binding: SkillRemovalBinding,
    localId: string,
  ): Promise<void>;
  hasSkillInstallReceipt(localId: string): Promise<boolean>;
  isSkillOriginPlan(value: unknown): value is SkillOriginPlan;
  planSkillInstallOriginCopy(
    source: string,
    destination: string,
  ): Promise<SkillOriginPlan | undefined>;
  skillOriginBinding(
    plan: SkillOriginPlan,
  ): Promise<'ours' | 'foreign' | 'unbound'>;
  skillOriginSnapshot(localId: string): Promise<string>;
  applySkillInstallOriginCopy(plan: SkillOriginPlan): Promise<void>;
  undoSkillInstallOriginCopy(plan: SkillOriginPlan): Promise<void>;
  recordSharedItemInstall(input: SkillSharedItemInstallRecord): void;
  recordSharedItemLocalUninstallDurably(input: {
    kind: SharedItemKind;
    localId: string;
  }): Promise<void>;
}

export type SharedSkillSource = Pick<
  SharedSkillDetail,
  'id' | 'name' | 'rawSkill' | 'contentHash'
> & { readonly package?: { readonly digest: string } };
export type PublicSkillSource = Pick<
  PublicSkillShareSnapshot,
  'name' | 'rawSkill' | 'contentHash'
> &
  Partial<Pick<PublicSkillShareSnapshot, 'scopedShare' | 'sourceRemoteId'>>;
export type PublicCollectionMembers = Pick<
  PublicCollectionShareSnapshot,
  'contentHash' | 'customSkills'
>;

export interface SkillStorePeerPorts {
  skillResourceContextEnabled(): Promise<boolean>;
  isInstalledSkillSourceId(
    sourceId: string,
    provenance?: { sourceType: string; source: string },
  ): Promise<boolean>;
  reportInstallFailure(
    error: unknown,
    source: SkillInstallFailureSource,
  ): Promise<{ appError?: AppError }>;
  recordSharedItemInstall(input: SkillSharedItemInstallRecord): Promise<void>;
  getSharedSkill(skillId: string): Promise<SharedSkillSource>;
  recordSharedSkillInstall(
    detail: SharedSkillSource,
    localId: string,
    localContentHash?: string,
    contextSnapshot?: string,
    role?: 'primary' | 'dependency',
  ): Promise<(() => Promise<void>) | undefined>;
  getPublicSkillShareSnapshot(externalId: string): Promise<PublicSkillSource>;
  getPublicCollectionShareSnapshot(
    externalId: string,
    skillId: string,
  ): Promise<PublicCollectionMembers>;
  approvePackagePublish?(
    gateId: string,
    folders: readonly {
      readonly resourceId: string;
      readonly localName: string;
      readonly created: boolean;
    }[],
    deadlineAtMs?: number,
  ): Promise<void>;
}

let bound: Partial<SkillStoreHostPorts> = {};
let peer: SkillStorePeerPorts | null = null;
const PEER_PORTS: ReadonlySet<string> = new Set<keyof SkillStorePeerPorts>([
  'skillResourceContextEnabled',
  'isInstalledSkillSourceId',
  'reportInstallFailure',
  'recordSharedItemInstall',
  'getSharedSkill',
  'recordSharedSkillInstall',
  'getPublicSkillShareSnapshot',
  'getPublicCollectionShareSnapshot',
]);

export function configureSkillStoreHost(
  ports: Partial<SkillStoreHostPorts>,
): void {
  const additions = { ...ports };
  for (const name of Object.keys(additions)) {
    if (
      Object.getOwnPropertyDescriptor(bound, name)?.value !== undefined ||
      (peer && PEER_PORTS.has(name))
    ) {
      throw new Error(`The skill store host has already bound ${name}.`);
    }
  }
  bound = { ...bound, ...additions };
}

export function configureSkillStorePeer(ports: SkillStorePeerPorts): void {
  if (peer) throw new Error('The skill store host has already bound a peer.');
  for (const name of PEER_PORTS)
    if (Object.getOwnPropertyDescriptor(bound, name)?.value !== undefined)
      throw new Error(`The skill store host has already bound ${name}.`);
  peer = ports;
}

export function skillStorePeer(): SkillStorePeerPorts | null {
  return currentPeer();
}

let overlay: {
  readonly ports: Partial<SkillStoreHostPorts>;
  readonly peer: SkillStorePeerPorts;
  readonly active: () => boolean;
} | null = null;

export function skillStoreHostIsBound(): boolean {
  return Object.keys(bound).length > 0 || peer !== null;
}

export function overlaySkillStoreHost(
  ports: Partial<SkillStoreHostPorts>,
  peerPorts: SkillStorePeerPorts,
  active: () => boolean,
): void {
  overlay = { ports: { ...ports }, peer: peerPorts, active };
}

function currentPeer(): SkillStorePeerPorts | null {
  return overlay?.active() ? overlay.peer : peer;
}

export function resetSkillStoreHostForTests(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Only tests can reset the skill store host.');
  }
  bound = {};
  peer = null;
  overlay = null;
}

const mainReads = new WeakMap<SharedSkillSource, SharedSkillDetail>();

export function readSharedSkill(skillId: string): Promise<SharedSkillSource> {
  const active = currentPeer();
  if (active) return active.getSharedSkill(skillId);
  return bind('getSharedSkill')(skillId).then((detail) => {
    mainReads.set(detail, detail);
    return detail;
  });
}

export function recordSharedSkillRead(
  detail: SharedSkillSource,
  localId: string,
  localContentHash?: string,
  contextSnapshot?: string,
  role?: 'primary' | 'dependency',
): Promise<(() => Promise<void>) | undefined> {
  const active = currentPeer();
  if (active)
    return active.recordSharedSkillInstall(
      detail,
      localId,
      localContentHash,
      contextSnapshot,
      role,
    );
  const full = mainReads.get(detail);
  if (!full)
    return Promise.reject(new Error('The shared skill was not read here.'));
  return bind('recordSharedSkillInstall')(
    full,
    localId,
    localContentHash,
    contextSnapshot,
    role,
  );
}

type Port = keyof SkillStoreHostPorts;
type Args<K extends Port> = Parameters<SkillStoreHostPorts[K]>;
type Result<K extends Port> = ReturnType<SkillStoreHostPorts[K]>;

function bind<K extends Port>(name: K): SkillStoreHostPorts[K] {
  const ported = overlay?.active() ? overlay.ports[name] : bound[name];
  if (!ported)
    throw new Error(
      `The skill store host has not bound ${name}, so nothing was read or written.`,
    );
  return ported;
}

function port<K extends Port>(name: K): (...args: Args<K>) => Result<K> {
  return (...args) =>
    (bind(name) as unknown as (...values: Args<K>) => Result<K>)(...args);
}

export const getDataDir = port('dataDir');
export const hostPlatform = port('platform');
export const BRAND = {
  get internalName(): string {
    return bind('brand')().internalName;
  },
  get displayName(): string {
    return bind('brand')().displayName;
  },
};
export const getBundledSkillsDir = port('bundledSkillsDir');
export const getBundledSkillDir = port('bundledSkillDir');
export const logMainProcessWarn = port('logWarn');
export const writeFileAtomically = port('writeFileAtomically');
export const writeFileAtomicallySync = port('writeFileAtomicallySync');
export const syncDirectory = port('syncDirectory');
export const syncTreeDurably = port('syncTreeDurably');
export const httpsGetBuffer = port('httpsGetBuffer');
export function parseFrontmatter<T = Record<string, unknown>>(
  content: string,
): T | null {
  return bind('parseFrontmatter')(content) as T | null;
}
export const parseFrontmatterAndBody = port('parseFrontmatterAndBody');
export const safeReadText = port('safeReadText');
export const parseGitHubSource = port('parseGitHubSource');
export const getCustomSkillNameValidationError = port(
  'getCustomSkillNameValidationError',
);
export const getSkillFilePathValidationError = port(
  'getSkillFilePathValidationError',
);
export const getGitHubToken = port('getGitHubToken');
export const fetchGitHubTree = port('fetchGitHubTree');
export const discoverSkillsFromGitHub = port('discoverSkillsFromGitHub');
export const fetchRiskAssessment = port('fetchRiskAssessment');
export const reportInstallFailure = port('reportInstallFailure');
export const isInstalledSkillSourceId = port('isInstalledSkillSourceId');
export const getSharedSkill = port('getSharedSkill');
export const getPublicSkillShareSnapshot = port('getPublicSkillShareSnapshot');
export const getPublicCollectionShareSnapshot = port(
  'getPublicCollectionShareSnapshot',
);
export const skillResourceContextEnabled = port('skillResourceContextEnabled');
export const skillContextSnapshot = port('skillContextSnapshot');
export const assertSkillContextSnapshot = port('assertSkillContextSnapshot');
export const assertStoredSkillContext = port('assertStoredSkillContext');
export const getSharedSkillInstallIds = port('getSharedSkillInstallIds');
export const recordSharedSkillInstall = port('recordSharedSkillInstall');
export const prepareSkillUninstall = port('prepareSkillUninstall');
export const recordSkillRemoval = port('recordSkillRemoval');
export const hasSkillInstallReceipt = port('hasSkillInstallReceipt');
export function isSkillOriginPlan(value: unknown): value is SkillOriginPlan {
  return bind('isSkillOriginPlan')(value);
}
export const planSkillInstallOriginCopy = port('planSkillInstallOriginCopy');
export const skillOriginBinding = port('skillOriginBinding');
export const skillOriginSnapshot = port('skillOriginSnapshot');
export const applySkillInstallOriginCopy = port('applySkillInstallOriginCopy');
export const undoSkillInstallOriginCopy = port('undoSkillInstallOriginCopy');
export const recordSharedItemInstall = port('recordSharedItemInstall');
export const recordSharedItemLocalUninstallDurably = port(
  'recordSharedItemLocalUninstallDurably',
);
