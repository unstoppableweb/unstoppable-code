import {
  authorityIdOf,
  authorityOfId,
} from '@canopy/protocol/authority-qualified-id';
import {
  normalizeRepoRemote,
  type CloudProjectBinding,
} from '@canopy/protocol/project-identity';
import type { RemoteControlSessionShellState } from '@canopy/protocol/remote-control/shell';
import type { SidebarItem } from '../types';

declare const REPOSITORY_KEY: unique symbol;

export type RepositoryKey = string & { readonly [REPOSITORY_KEY]: true };

export function isRepositoryKey(value: string): value is RepositoryKey {
  return normalizeRepoRemote(`https://${value}.git`)?.remoteKey === value;
}

export function repositoryKeyOf(remote: string): RepositoryKey | null {
  const key = normalizeRepoRemote(remote)?.remoteKey;
  return key !== undefined && isRepositoryKey(key) ? key : null;
}

export type ProjectOwner =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: string };

export type ProjectKind = 'single-repo' | 'multi-repo' | 'cowork';

export interface ProjectCopy {
  readonly projectId: string;
  readonly name: string;
  readonly color: string | null;
  readonly kind: ProjectKind;
  readonly owner: ProjectOwner;
  readonly identity: string | null;
  readonly repositoryKeys: readonly RepositoryKey[] | null;
  readonly notSent?: readonly NotSentProjectField[];
}

export type NotSentProjectField =
  | 'owner'
  | 'identity'
  | 'repository-list'
  | 'repository-address';

export interface PairedComputerProjects {
  readonly deviceId: string;
  readonly projects: readonly ProjectCopy[];
}

export interface ProjectGroupingInput {
  readonly local: readonly ProjectCopy[];
  readonly paired: readonly PairedComputerProjects[];
}

export type ProjectComputer =
  | { readonly kind: 'local' }
  | { readonly kind: 'paired-computer'; readonly deviceId: string };

export interface ProjectGroupMember {
  readonly computer: ProjectComputer;
  readonly projectId: string;
  readonly notSent?: readonly NotSentProjectField[];
}

export interface ProjectGroup {
  readonly key: string;
  readonly name: string;
  readonly color: string | null;
  readonly kind: ProjectKind;
  readonly owner: ProjectOwner;
  readonly setUpHere: boolean;
  readonly members: readonly ProjectGroupMember[];
}

export interface ProjectGrouping {
  readonly groups: readonly ProjectGroup[];
  readonly byLocalProject: ReadonlyMap<string, ProjectGroup>;
  readonly byPairedProject: ReadonlyMap<
    string,
    ReadonlyMap<string, ProjectGroup>
  >;
}

export type ProjectGrouper = (input: ProjectGroupingInput) => ProjectGrouping;

interface Entry {
  readonly copy: ProjectCopy;
  readonly computer: Computer;
  readonly index: number;
}

interface Computer {
  readonly rank: number;
  readonly computer: ProjectComputer;
  readonly prefix: string;
  readonly byProject: Map<string, ProjectGroup>;
}

interface Match {
  readonly kind: 'identity' | 'repositories';
  readonly owner: ProjectOwner;
  readonly value: string;
  readonly projectKind: ProjectKind;
  readonly entries: Entry[];
}

interface OwnerIndex {
  readonly owner: ProjectOwner;
  readonly byIdentity: Map<string, Match>;
  readonly bySingleAddress: Map<string, AddressSlot>;
  readonly byMultiAddress: Map<string, AddressSlot>;
}

interface AddressSlot {
  identity: Match | null | undefined;
  loose: Match | undefined;
}

const LOCAL_COMPUTER: ProjectComputer = { kind: 'local' };
const PERSONAL: ProjectOwner = { kind: 'personal' };

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function ownerKeyOf(owner: ProjectOwner): string {
  return owner.kind === 'personal'
    ? 'personal'
    : `organization:${owner.organizationId}`;
}

const joinedAddresses = new WeakMap<readonly RepositoryKey[], string>();

function joinAddresses(keys: readonly RepositoryKey[]): string {
  const known = joinedAddresses.get(keys);
  if (known !== undefined) return known;
  const joined = [...new Set(keys)].sort(compareCodeUnits).join(' ');
  joinedAddresses.set(keys, joined);
  return joined;
}

function addressOf(
  index: OwnerIndex,
  copy: ProjectCopy,
): { map: Map<string, AddressSlot>; address: string } | null {
  const keys = copy.repositoryKeys;
  if (keys === null || keys.length === 0) return null;
  if (copy.kind === 'single-repo') {
    const [first] = keys;
    if (first === undefined) return null;
    for (const key of keys) if (key !== first) return null;
    return { map: index.bySingleAddress, address: first };
  }
  if (copy.kind === 'multi-repo') {
    return { map: index.byMultiAddress, address: joinAddresses(keys) };
  }
  return null;
}

function compareWithinComputer(left: Entry, right: Entry): number {
  const a = left.copy.identity;
  const b = right.copy.identity;
  if (a !== b) {
    if (a === null) return 1;
    if (b === null) return -1;
    return compareCodeUnits(a, b);
  }
  return compareCodeUnits(left.copy.projectId, right.copy.projectId);
}

function sameKeys(
  left: readonly RepositoryKey[] | null,
  right: readonly RepositoryKey[] | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null || left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameOwner(left: ProjectOwner, right: ProjectOwner): boolean {
  return left.kind === 'personal'
    ? right.kind === 'personal'
    : right.kind === 'organization' &&
        left.organizationId === right.organizationId;
}

function sameCopy(left: ProjectCopy, right: ProjectCopy): boolean {
  return (
    left === right ||
    (left.projectId === right.projectId &&
      left.name === right.name &&
      left.color === right.color &&
      left.kind === right.kind &&
      left.identity === right.identity &&
      left.notSent === right.notSent &&
      sameOwner(left.owner, right.owner) &&
      sameKeys(left.repositoryKeys, right.repositoryKeys))
  );
}

function sameCopies(
  left: readonly ProjectCopy[],
  right: readonly ProjectCopy[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === undefined || b === undefined || !sameCopy(a, b)) return false;
  }
  return true;
}

function sameInput(
  left: ProjectGroupingInput,
  right: ProjectGroupingInput,
): boolean {
  if (left === right) return true;
  if (
    left.paired.length !== right.paired.length ||
    !sameCopies(left.local, right.local)
  ) {
    return false;
  }
  for (let i = 0; i < left.paired.length; i += 1) {
    const a = left.paired[i];
    const b = right.paired[i];
    if (
      a === undefined ||
      b === undefined ||
      a.deviceId !== b.deviceId ||
      !sameCopies(a.projects, b.projects)
    ) {
      return false;
    }
  }
  return true;
}

function isQualifiableId(id: string): boolean {
  return id.length > 0 && !id.includes(':') && !id.includes('/');
}

function rankComputers(
  input: ProjectGroupingInput,
): { computer: Computer; projects: readonly ProjectCopy[] }[] {
  const paired = new Map<string, readonly ProjectCopy[]>();
  for (const { deviceId, projects } of input.paired) {
    if (paired.has(deviceId)) continue;
    const authority = authorityOfId(
      authorityIdOf({ kind: 'paired-computer', deviceId }),
    );
    if (authority?.kind === 'paired-computer') paired.set(deviceId, projects);
  }
  const ranked = [
    {
      computer: {
        rank: 0,
        computer: LOCAL_COMPUTER,
        prefix: '',
        byProject: new Map<string, ProjectGroup>(),
      },
      projects: input.local,
    },
  ];
  const deviceIds = [...paired.keys()].sort(compareCodeUnits);
  for (let i = 0; i < deviceIds.length; i += 1) {
    const deviceId = deviceIds[i] ?? '';
    const computer: ProjectComputer = { kind: 'paired-computer', deviceId };
    ranked.push({
      computer: {
        rank: i + 1,
        computer,
        prefix: `${authorityIdOf(computer)}:`,
        byProject: new Map<string, ProjectGroup>(),
      },
      projects: paired.get(deviceId) ?? [],
    });
  }
  return ranked;
}

class Matcher {
  private readonly personal: OwnerIndex = Matcher.index(PERSONAL);
  private readonly organizations = new Map<string, OwnerIndex>();
  readonly matches: Match[] = [];
  readonly alone: Entry[] = [];
  private readonly withoutIdentity: Entry[] = [];

  private static index(owner: ProjectOwner): OwnerIndex {
    return {
      owner,
      byIdentity: new Map(),
      bySingleAddress: new Map(),
      byMultiAddress: new Map(),
    };
  }

  private indexOf(owner: ProjectOwner): OwnerIndex {
    if (owner.kind === 'personal') return this.personal;
    let index = this.organizations.get(owner.organizationId);
    if (index === undefined) {
      index = Matcher.index(owner);
      this.organizations.set(owner.organizationId, index);
    }
    return index;
  }

  add(entry: Entry): void {
    const identity = entry.copy.identity;
    if (identity === null) {
      this.withoutIdentity.push(entry);
      return;
    }
    const index = this.indexOf(entry.copy.owner);
    let match = index.byIdentity.get(identity);
    if (match === undefined) {
      match = {
        kind: 'identity',
        owner: index.owner,
        value: identity,
        projectKind: entry.copy.kind,
        entries: [entry],
      };
      index.byIdentity.set(identity, match);
      this.matches.push(match);
    } else {
      match.entries.push(entry);
    }
    const at = addressOf(index, entry.copy);
    if (at === null) return;
    const slot = at.map.get(at.address);
    if (slot === undefined) {
      at.map.set(at.address, { identity: match, loose: undefined });
    } else if (slot.identity !== match) {
      slot.identity = slot.identity === undefined ? match : null;
    }
  }

  finish(): void {
    for (const entry of this.withoutIdentity) {
      const index = this.indexOf(entry.copy.owner);
      const at = addressOf(index, entry.copy);
      if (at === null) {
        this.alone.push(entry);
        continue;
      }
      let slot = at.map.get(at.address);
      if (slot === undefined) {
        slot = { identity: undefined, loose: undefined };
        at.map.set(at.address, slot);
      }
      if (slot.identity !== undefined && slot.identity !== null) {
        slot.identity.entries.push(entry);
      } else if (slot.loose === undefined) {
        slot.loose = {
          kind: 'repositories',
          owner: index.owner,
          value: at.address,
          projectKind: entry.copy.kind,
          entries: [entry],
        };
        this.matches.push(slot.loose);
      } else {
        slot.loose.entries.push(entry);
      }
    }
  }
}

function memberOf(entry: Entry): ProjectGroupMember {
  const projectId = `${entry.computer.prefix}${entry.copy.projectId}`;
  const notSent = entry.copy.notSent;
  return notSent === undefined
    ? { computer: entry.computer.computer, projectId }
    : { computer: entry.computer.computer, projectId, notSent };
}

function matchKey(match: Match): string {
  const owner = ownerKeyOf(match.owner);
  return match.kind === 'identity'
    ? `project:${owner}:${match.value}`
    : `repos:${owner}:${match.projectKind}:${match.value}`;
}

function groupOf(key: string, members: readonly Entry[]): ProjectGroup {
  const [first] = members;
  if (first === undefined) throw new RangeError('A project group has no copy.');
  const list: ProjectGroupMember[] = [];
  for (const entry of members) list.push(memberOf(entry));
  const group: ProjectGroup = {
    key,
    name: first.copy.name,
    color: first.copy.color,
    kind: first.copy.kind,
    owner: first.copy.owner,
    setUpHere: first.computer.rank === 0,
    members: list,
  };
  for (const entry of members) {
    entry.computer.byProject.set(entry.copy.projectId, group);
  }
  return group;
}

function splitMatch(
  match: Match,
  emit: (group: ProjectGroup, first: Entry) => void,
): void {
  const entries = match.entries;
  const key = matchKey(match);
  const [only] = entries;
  if (only === undefined) return;
  if (entries.length === 1) {
    emit(groupOf(key, entries), only);
    return;
  }
  entries.sort(
    (left, right): number =>
      left.computer.rank - right.computer.rank ||
      compareWithinComputer(left, right),
  );
  const lanes: Entry[][] = [];
  let lane = 0;
  let previousRank = -1;
  for (const entry of entries) {
    lane = entry.computer.rank === previousRank ? lane + 1 : 0;
    previousRank = entry.computer.rank;
    const members = lanes[lane];
    if (members === undefined) lanes[lane] = [entry];
    else members.push(entry);
  }
  for (let position = 0; position < lanes.length; position += 1) {
    const members = lanes[position] ?? [];
    const [first] = members;
    if (first === undefined) continue;
    const laneKey =
      position === 0
        ? key
        : `${key}#${first.computer.prefix}${first.copy.projectId}`;
    emit(groupOf(laneKey, members), first);
  }
}

export function groupProjects(input: ProjectGroupingInput): ProjectGrouping {
  const ranked = rankComputers(input);
  const matcher = new Matcher();
  const offsets: number[] = [];
  let total = 0;
  for (const { computer, projects } of ranked) {
    offsets.push(total);
    total += projects.length;
    const seen = new Set<string>();
    for (let index = 0; index < projects.length; index += 1) {
      const copy = projects[index];
      if (copy === undefined) continue;
      const id = copy.projectId;
      if (!isQualifiableId(id) || seen.has(id)) continue;
      seen.add(id);
      matcher.add({ copy, computer, index });
    }
  }
  matcher.finish();
  const places = new Array<ProjectGroup | undefined>(total);
  const emit = (group: ProjectGroup, first: Entry): void => {
    places[(offsets[first.computer.rank] ?? 0) + first.index] = group;
  };
  for (const match of matcher.matches) splitMatch(match, emit);
  for (const entry of matcher.alone) {
    emit(
      groupOf(`copy:${entry.computer.prefix}${entry.copy.projectId}`, [entry]),
      entry,
    );
  }
  const groups: ProjectGroup[] = [];
  for (const group of places) if (group !== undefined) groups.push(group);
  const byPairedProject = new Map<string, ReadonlyMap<string, ProjectGroup>>();
  for (const { computer } of ranked) {
    if (computer.computer.kind === 'paired-computer') {
      byPairedProject.set(computer.computer.deviceId, computer.byProject);
    }
  }
  return {
    groups,
    byLocalProject: ranked[0]?.computer.byProject ?? new Map(),
    byPairedProject,
  };
}

export function createProjectGrouper(): ProjectGrouper {
  let previous: {
    input: ProjectGroupingInput;
    result: ProjectGrouping;
  } | null = null;
  return (input: ProjectGroupingInput): ProjectGrouping => {
    if (previous !== null && sameInput(previous.input, input)) {
      return previous.result;
    }
    const result = groupProjects(input);
    previous = { input, result };
    return result;
  };
}

export interface LocalProjectFacts {
  readonly cloudBinding: CloudProjectBinding | undefined;
  readonly repositoryRemotes: readonly (string | null)[];
}

function bindingStopped(binding: CloudProjectBinding): boolean {
  const detachedAt: unknown = binding.detachedAt;
  const movedTo: unknown = binding.movedTo;
  return (
    (typeof detachedAt === 'string' && detachedAt.length > 0) ||
    (typeof movedTo === 'object' && movedTo !== null)
  );
}

function personalIdentity(
  binding: CloudProjectBinding | undefined,
  accountId: string | null,
): string | null {
  return binding !== undefined &&
    binding.ownerType === 'user' &&
    accountId !== null &&
    binding.accountId === accountId &&
    !bindingStopped(binding)
    ? binding.projectId
    : null;
}

function repositoryKeysOf(
  remotes: readonly (string | null)[],
): RepositoryKey[] | null {
  const keys: RepositoryKey[] = [];
  for (const remote of remotes) {
    const key = remote === null ? null : repositoryKeyOf(remote);
    if (key === null) return null;
    keys.push(key);
  }
  return keys.length === 0 ? null : keys;
}

export function localProjectCopy(
  item: SidebarItem,
  facts: LocalProjectFacts | null,
  accountId: string | null,
): ProjectCopy {
  const owner: ProjectOwner =
    item.owner === undefined
      ? { kind: 'personal' }
      : { kind: 'organization', organizationId: item.owner.organizationId };
  const identity =
    item.owner === undefined
      ? personalIdentity(facts?.cloudBinding, accountId)
      : item.owner.projectId;
  const addressable =
    facts !== null &&
    item.type !== 'cowork' &&
    !(item.type === 'multi-repo' && item.temporary === true);
  return {
    projectId: item.id,
    name: item.name,
    color: item.color,
    kind: item.type,
    owner,
    identity,
    repositoryKeys: addressable
      ? repositoryKeysOf(facts.repositoryRemotes)
      : null,
  };
}

export type PairedSnapshotWorkspace =
  RemoteControlSessionShellState['workspaces'][number];

const NOT_SENT_OWNER: readonly NotSentProjectField[] = ['owner'];
const NOT_SENT_IDENTITY: readonly NotSentProjectField[] = ['identity'];
const NOT_SENT_LIST: readonly NotSentProjectField[] = [
  'identity',
  'repository-list',
];
const NOT_SENT_ADDRESS: readonly NotSentProjectField[] = [
  'identity',
  'repository-address',
];

function snapshotRepositoryKey(
  workspace: PairedSnapshotWorkspace,
): RepositoryKey | null {
  const repository = workspace.repositoryIdentity;
  if (repository === undefined) return null;
  const key = `github.com/${repository.owner}/${repository.repo}`;
  return isRepositoryKey(key) ? key : null;
}

function readPairedCopy(
  workspace: PairedSnapshotWorkspace,
): ProjectCopy | null {
  if (workspace.placeholder !== undefined || workspace.sharedFrom === true) {
    return null;
  }
  const base = {
    projectId: workspace.localId,
    name: workspace.name,
    color: workspace.color ?? null,
    kind: workspace.type,
  };
  const owner = workspace.owner;
  const key =
    workspace.type === 'single-repo' ? snapshotRepositoryKey(workspace) : null;
  if (owner?.type === 'organization') {
    const organization: ProjectOwner = {
      kind: 'organization',
      organizationId: owner.organizationId,
    };
    if (owner.organizationId.length === 0 || owner.projectId.length === 0) {
      return {
        ...base,
        owner: organization,
        identity: null,
        repositoryKeys: null,
        notSent: NOT_SENT_OWNER,
      };
    }
    return {
      ...base,
      owner: organization,
      identity: owner.projectId,
      repositoryKeys: key === null ? null : [key],
    };
  }
  if (owner?.type === 'cloud-organization') {
    return {
      ...base,
      owner: { kind: 'organization', organizationId: owner.organizationId },
      identity: null,
      repositoryKeys: null,
      notSent: NOT_SENT_OWNER,
    };
  }
  const personal: ProjectOwner = { kind: 'personal' };
  if (key !== null) {
    return {
      ...base,
      owner: personal,
      identity: null,
      repositoryKeys: [key],
      notSent: NOT_SENT_IDENTITY,
    };
  }
  return {
    ...base,
    owner: personal,
    identity: null,
    repositoryKeys: null,
    notSent:
      workspace.type === 'multi-repo'
        ? NOT_SENT_LIST
        : workspace.type === 'single-repo'
          ? NOT_SENT_ADDRESS
          : NOT_SENT_IDENTITY,
  };
}

const pairedCopies = new WeakMap<
  readonly PairedSnapshotWorkspace[],
  readonly ProjectCopy[]
>();

export function pairedComputerProjects(
  deviceId: string,
  workspaces: readonly PairedSnapshotWorkspace[],
): PairedComputerProjects {
  let projects = pairedCopies.get(workspaces);
  if (projects === undefined) {
    const copies: ProjectCopy[] = [];
    for (const workspace of workspaces) {
      const copy = readPairedCopy(workspace);
      if (copy !== null) copies.push(copy);
    }
    projects = copies;
    pairedCopies.set(workspaces, projects);
  }
  return { deviceId, projects };
}
