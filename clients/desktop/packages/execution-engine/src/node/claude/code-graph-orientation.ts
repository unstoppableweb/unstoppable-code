import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  getCanonicalCanopyToolKey,
  type CanopyInjectedToolKey,
} from '../../lib/canopy-injected-tools';
import {
  buildClaudeCodeGraphPreToolUseContext,
  type ClaudeCodeGraphPreToolUseInput,
} from './code-graph-search-steering';

export interface ClaudeCodeGraphSteeringPorts {
  readonly databasePath: (projectId: string, worktreeId: string) => string;
  readonly repositoryRoots: (
    scope: ClaudeCodeGraphOrientationScope,
  ) => Promise<readonly string[]>;
  readonly buildStamp: (
    scope: ClaudeCodeGraphOrientationScope,
  ) => Promise<string | null>;
}

export interface ClaudeCodeGraphOrientation {
  beginToolCall(
    scope: ClaudeCodeGraphOrientationScope,
    toolUseId: string,
    toolName?: string,
  ): Promise<void>;
  recordOrientation(
    scope: ClaudeCodeGraphOrientationScope,
    call?: ClaudeCodeGraphToolCall,
  ): Promise<void>;
  steerToolUse(
    scope: ClaudeCodeGraphOrientationScope,
    input: ClaudeCodeGraphPreToolUseInput & { orientationBlocked: boolean },
  ): Promise<ClaudeCodeGraphSteering | undefined>;
}

export interface ClaudeCodeGraphOrientationScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  turn: object;
}

export interface GraphIdentity {
  instance: string;
  content: string;
}

interface StampedGraph {
  graph: GraphIdentity;
  stamp: string;
}

interface UnstampedGraph {
  graph: GraphIdentity;
  stamp: null;
}

type GraphState = StampedGraph | 'absent' | null;

interface OrientationEntry {
  graph: GraphIdentity | null;
  stamp: string | null;
  heads: string | null;
  membership: string | null;
  turn: object;
}

export interface ClaudeCodeGraphSteering {
  decision: 'deny' | 'advise';
  context: string;
}

interface SteeredChat {
  denied: boolean;
  advisedTurn: object | undefined;
}

const MAX_ORIENTED_CHATS = 256;
const COMMIT_ID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const MAX_PENDING_CALLS = 64;

interface SharedStampRead {
  startedOn: GraphIdentity;
  result: Promise<GraphState>;
}

function graphKey(scope: ClaudeCodeGraphOrientationScope): string {
  return `${scope.projectId}\0${scope.worktreeId}`;
}

function orientationKey(scope: ClaudeCodeGraphOrientationScope): string {
  return `${graphKey(scope)}\0${scope.chatId}`;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function readGraphIdentity(
  dbPath: string,
): Promise<GraphIdentity | 'absent' | null> {
  try {
    const database = await stat(dbPath, { bigint: true }).catch(
      (error: unknown): 'absent' | null =>
        isMissingFileError(error) ? 'absent' : null,
    );
    if (database === null || database === 'absent') return database;
    const wal = await stat(`${dbPath}-wal`, { bigint: true }).then(
      (stats) =>
        stats.size === BigInt(0)
          ? 'absent'
          : `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.size}`,
      (error: unknown) => {
        if (isMissingFileError(error)) return 'absent';
        throw error;
      },
    );
    return {
      instance: `${database.dev}:${database.ino}`,
      content: `${database.mtimeNs}:${database.size}/${wal}`,
    };
  } catch {
    return null;
  }
}

function isGraphIdentity(
  value: GraphIdentity | 'absent' | null,
): value is GraphIdentity {
  return value !== null && value !== 'absent';
}

function isStampedGraph(
  value: GraphState | UnstampedGraph,
): value is StampedGraph {
  return value !== null && value !== 'absent' && value.stamp !== null;
}

async function readOptionalText(filePath: string): Promise<string | null> {
  try {
    return (await readFile(filePath, 'utf8')).trim();
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function resolveGitDirectory(repositoryRoot: string): Promise<string> {
  const dotGit = path.join(repositoryRoot, '.git');
  const dotGitStats = await stat(dotGit);
  if (dotGitStats.isDirectory()) return dotGit;
  const pointer = /^gitdir:\s*(.+)$/i.exec(
    (await readFile(dotGit, 'utf8')).trim(),
  );
  const target = pointer?.[1]?.trim();
  if (!target) {
    throw new Error('Git worktree pointer did not contain a gitdir');
  }
  return path.resolve(repositoryRoot, target);
}

function isSafeRefName(ref: string): boolean {
  return (
    ref.startsWith('refs/') &&
    !ref.split('/').some((segment) => segment === '' || segment === '..')
  );
}

function packedRefCommit(packedRefs: string, ref: string): string | null {
  for (const line of packedRefs.split('\n')) {
    const [commit, name] = line.trim().split(' ');
    if (name === ref && commit && COMMIT_ID_PATTERN.test(commit)) {
      return commit;
    }
  }
  return null;
}

async function resolveCommonDirectory(gitDirectory: string): Promise<string> {
  const pointer = await readOptionalText(path.join(gitDirectory, 'commondir'));
  return pointer ? path.resolve(gitDirectory, pointer) : gitDirectory;
}

async function readRefCommit(
  gitDirectory: string,
  ref: string,
): Promise<string | null> {
  const commonDirectory = await resolveCommonDirectory(gitDirectory);
  const usesReftable = await stat(path.join(commonDirectory, 'reftable')).then(
    () => true,
    () => false,
  );
  if (usesReftable) return null;
  const refDirectories =
    commonDirectory === gitDirectory
      ? [gitDirectory]
      : [gitDirectory, commonDirectory];
  for (const directory of refDirectories) {
    const loose = await readOptionalText(path.join(directory, ref));
    if (loose !== null) {
      return COMMIT_ID_PATTERN.test(loose) ? loose : null;
    }
  }
  const packedRefs = await readOptionalText(
    path.join(commonDirectory, 'packed-refs'),
  );
  return (packedRefs ? packedRefCommit(packedRefs, ref) : null) ?? 'unborn';
}

async function readHeadIdentity(
  repositoryRoot: string,
): Promise<string | null> {
  try {
    const gitDirectory = await resolveGitDirectory(repositoryRoot);
    const head = await readOptionalText(path.join(gitDirectory, 'HEAD'));
    if (!head) return null;
    if (COMMIT_ID_PATTERN.test(head)) return head;
    const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
    if (!ref || !isSafeRefName(ref)) return null;
    const commit = await readRefCommit(gitDirectory, ref);
    return commit === null ? null : `${ref}=${commit}`;
  } catch {
    return null;
  }
}

interface RepositoryIdentity {
  heads: string | null;
  membership: string | null;
}

interface OrientationIdentity extends RepositoryIdentity {
  graph: GraphIdentity | 'absent' | null;
}

interface CallSnapshot extends RepositoryIdentity {
  graph: GraphState | UnstampedGraph;
}

async function readHeads(
  repositoryRoots: readonly string[],
): Promise<string | null> {
  const heads = await Promise.all(
    repositoryRoots.map((root) => readHeadIdentity(root)),
  );
  return repositoryRoots.length === 0 || heads.some((head) => head === null)
    ? null
    : repositoryRoots
        .map((root, index) => `${root}@${heads[index]}`)
        .join('\n');
}

function changed(recorded: string | null, current: string | null): boolean {
  return recorded !== null && current !== null && recorded !== current;
}

function sameGraph(left: GraphIdentity, right: GraphIdentity): boolean {
  return left.instance === right.instance && left.content === right.content;
}

function pendingCallKey(
  scope: ClaudeCodeGraphOrientationScope,
  toolUseId: string,
): string {
  return `${orientationKey(scope)}\0${toolUseId}`;
}

const BUILD_STAMP_REPORTING_TOOL_KEYS: ReadonlySet<CanopyInjectedToolKey> =
  new Set<CanopyInjectedToolKey>([
    'get_code_graph_context',
    'build_or_update_code_graph',
    'detect_changed_symbols',
    'compare_change_impact',
    'get_review_context',
  ]);

function reportsBuildStamp(toolName: string | undefined): boolean {
  const key = getCanonicalCanopyToolKey(toolName);
  return key !== null && BUILD_STAMP_REPORTING_TOOL_KEYS.has(key);
}

export interface ClaudeCodeGraphToolCall {
  toolUseId?: string;
  rebuildsGraph: boolean;
  answeredBuildAt: number | null;
}

export interface ClaudeCodeGraphToolAnswer {
  failed: boolean;
  lastBuildAt: number | null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonAnswer(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function readClaudeCodeGraphToolAnswer(
  toolResponse: unknown,
): ClaudeCodeGraphToolAnswer {
  const blocks: unknown[] = Array.isArray(toolResponse)
    ? toolResponse
    : isObjectRecord(toolResponse) && Array.isArray(toolResponse.content)
      ? toolResponse.content
      : [];
  const answers: unknown[] = [];
  if (typeof toolResponse === 'string') {
    answers.push(parseJsonAnswer(toolResponse));
  }
  if (isObjectRecord(toolResponse) && 'structuredContent' in toolResponse) {
    answers.push(toolResponse.structuredContent);
  }
  for (const block of blocks) {
    if (
      isObjectRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string'
    ) {
      answers.push(parseJsonAnswer(block.text));
    }
  }
  const failed =
    (isObjectRecord(toolResponse) && toolResponse.isError === true) ||
    answers.some(
      (answer) => isObjectRecord(answer) && answer.status === 'error',
    );
  const stamps: number[] = [];
  for (const answer of answers) {
    if (
      isObjectRecord(answer) &&
      typeof answer.lastBuildAt === 'number' &&
      Number.isFinite(answer.lastBuildAt) &&
      !stamps.includes(answer.lastBuildAt)
    ) {
      stamps.push(answer.lastBuildAt);
    }
  }
  return {
    failed,
    lastBuildAt: stamps.length === 1 ? (stamps[0] ?? null) : null,
  };
}

type AnswerAttribution = 'attributed' | 'unattributable' | 'mismatch';

function attributeAnswer(
  call: ClaudeCodeGraphToolCall,
  before: CallSnapshot | undefined,
  current: GraphState,
): AnswerAttribution {
  const startedOn = before?.graph ?? null;
  if (call.answeredBuildAt !== null) {
    if (current === null) return 'unattributable';
    if (current === 'absent') return 'mismatch';
    const stamp = Number(current.stamp);
    if (!Number.isFinite(stamp)) return 'unattributable';
    if (stamp !== call.answeredBuildAt) return 'mismatch';
    if (startedOn === null) return 'unattributable';
    return call.rebuildsGraph ||
      (startedOn !== 'absent' &&
        startedOn.graph.instance === current.graph.instance)
      ? 'attributed'
      : 'mismatch';
  }
  if (
    startedOn !== null &&
    startedOn !== 'absent' &&
    startedOn.stamp === null &&
    current !== null &&
    !call.rebuildsGraph
  ) {
    return current !== 'absent' && sameGraph(startedOn.graph, current.graph)
      ? 'unattributable'
      : 'mismatch';
  }
  if (!isStampedGraph(startedOn) || current === null) return 'unattributable';
  if (
    current !== 'absent' &&
    current.graph.instance === startedOn.graph.instance &&
    current.stamp === startedOn.stamp
  ) {
    return 'attributed';
  }
  return call.rebuildsGraph ? 'unattributable' : 'mismatch';
}

export function createClaudeCodeGraphOrientation(
  ports: ClaudeCodeGraphSteeringPorts,
): ClaudeCodeGraphOrientation {
  const readIdentity = (
    scope: ClaudeCodeGraphOrientationScope,
  ): ReturnType<typeof readGraphIdentity> =>
    Promise.resolve()
      .then(() =>
        readGraphIdentity(
          ports.databasePath(scope.projectId, scope.worktreeId),
        ),
      )
      .catch(() => null);
  const readBuildStamp = (
    scope: ClaudeCodeGraphOrientationScope,
  ): Promise<string | null> => ports.buildStamp(scope).catch(() => null);
  const orientations = new Map<string, OrientationEntry>();
  const steeredChats = new Map<string, SteeredChat>();
  const pendingCalls = new Map<string, CallSnapshot>();
  const sharedStampReads = new Map<string, SharedStampRead>();

  async function readRepositoryIdentity(
    scope: ClaudeCodeGraphOrientationScope,
  ): Promise<RepositoryIdentity> {
    const roots = await ports.repositoryRoots(scope).then(
      (resolved) => Array.from(new Set(resolved)).sort(),
      (): null => null,
    );
    if (roots === null) return { heads: null, membership: null };
    return { heads: await readHeads(roots), membership: JSON.stringify(roots) };
  }

  async function readOrientationIdentity(
    scope: ClaudeCodeGraphOrientationScope,
  ): Promise<OrientationIdentity> {
    const [graph, repositories] = await Promise.all([
      readIdentity(scope),
      readRepositoryIdentity(scope),
    ]);
    return { graph, ...repositories };
  }

  async function readStampedGraph(
    scope: ClaudeCodeGraphOrientationScope,
    observed?: GraphIdentity,
  ): Promise<GraphState> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before =
        attempt === 0 && observed !== undefined
          ? observed
          : await readIdentity(scope);
      if (!isGraphIdentity(before)) return before;
      const stamp = await readBuildStamp(scope);
      if (stamp === null) return null;
      const after = await readIdentity(scope);
      if (isGraphIdentity(after) && sameGraph(before, after)) {
        return { graph: after, stamp };
      }
    }
    return null;
  }

  function readStampedGraphForProbe(
    scope: ClaudeCodeGraphOrientationScope,
    observed: GraphIdentity,
  ): Promise<GraphState> {
    const key = graphKey(scope);
    const inFlight = sharedStampReads.get(key);
    if (inFlight !== undefined && sameGraph(inFlight.startedOn, observed)) {
      return inFlight.result;
    }
    const read: SharedStampRead = {
      startedOn: observed,
      result: readStampedGraph(scope, observed).finally(() => {
        if (sharedStampReads.get(key) === read) sharedStampReads.delete(key);
      }),
    };
    sharedStampReads.set(key, read);
    return read.result;
  }

  async function readUnstampedGraph(
    scope: ClaudeCodeGraphOrientationScope,
  ): Promise<UnstampedGraph | 'absent' | null> {
    const graph = await readIdentity(scope);
    return isGraphIdentity(graph) ? { graph, stamp: null } : graph;
  }

  function remember(key: string, entry: OrientationEntry): void {
    orientations.delete(key);
    orientations.set(key, entry);
    if (orientations.size > MAX_ORIENTED_CHATS) {
      const leastRecent = orientations.keys().next().value;
      if (leastRecent !== undefined) orientations.delete(leastRecent);
    }
  }

  async function beginClaudeCodeGraphToolCall(
    scope: ClaudeCodeGraphOrientationScope,
    toolUseId: string,
    toolName?: string,
  ): Promise<void> {
    const [graph, repositories] = await Promise.all([
      reportsBuildStamp(toolName)
        ? readUnstampedGraph(scope)
        : readStampedGraph(scope),
      readRepositoryIdentity(scope),
    ]);
    const key = pendingCallKey(scope, toolUseId);
    pendingCalls.set(key, { graph, ...repositories });
    if (pendingCalls.size > MAX_PENDING_CALLS) {
      const oldest = pendingCalls.keys().next().value;
      if (oldest !== undefined) pendingCalls.delete(oldest);
    }
  }

  async function recordClaudeCodeGraphOrientation(
    scope: ClaudeCodeGraphOrientationScope,
    call?: ClaudeCodeGraphToolCall,
  ): Promise<void> {
    const key = orientationKey(scope);
    rememberSteering(key, { denied: true });
    const before =
      call?.toolUseId === undefined
        ? undefined
        : pendingCalls.get(pendingCallKey(scope, call.toolUseId));
    if (call?.toolUseId !== undefined) {
      pendingCalls.delete(pendingCallKey(scope, call.toolUseId));
    }
    const [{ heads, membership }, current] = await Promise.all([
      readRepositoryIdentity(scope),
      readStampedGraph(scope),
    ]);
    const attribution =
      call === undefined
        ? 'attributed'
        : attributeAnswer(call, before, current);
    if (
      attribution === 'mismatch' ||
      (before !== undefined &&
        (changed(before.membership, membership) ||
          changed(before.heads, heads)))
    ) {
      orientations.delete(key);
      return;
    }
    const durable =
      attribution === 'attributed' &&
      heads !== null &&
      (call === undefined || (before !== undefined && before.heads !== null)) &&
      isStampedGraph(current)
        ? current
        : null;
    if (durable === null && (await keepsValidOrientation(scope, key))) return;
    remember(key, {
      graph: durable?.graph ?? null,
      stamp: durable?.stamp ?? null,
      heads: durable === null ? null : heads,
      membership,
      turn: scope.turn,
    });
  }

  async function graphStillOriented(
    scope: ClaudeCodeGraphOrientationScope,
    entry: OrientationEntry,
    current: GraphIdentity | 'absent' | null,
    shareStampRead: boolean,
  ): Promise<boolean> {
    const recorded = entry.graph;
    if (recorded === null || current === null) return true;
    if (current === 'absent' || recorded.instance !== current.instance) {
      return false;
    }
    if (recorded.content === current.content) return true;
    const stamped = shareStampRead
      ? await readStampedGraphForProbe(scope, current)
      : await readStampedGraph(scope, current);
    if (
      !isStampedGraph(stamped) ||
      stamped.graph.instance !== recorded.instance ||
      stamped.stamp !== entry.stamp
    ) {
      return false;
    }
    entry.graph = stamped.graph;
    return true;
  }

  async function revalidateOrientation(
    scope: ClaudeCodeGraphOrientationScope,
    key: string,
    entry: OrientationEntry,
    shareStampRead: boolean,
  ): Promise<boolean> {
    const identity = await readOrientationIdentity(scope);
    if (orientations.get(key) !== entry) return false;
    const oriented =
      !changed(entry.membership, identity.membership) &&
      !changed(entry.heads, identity.heads) &&
      (await graphStillOriented(scope, entry, identity.graph, shareStampRead));
    if (orientations.get(key) !== entry) return false;
    if (!oriented) {
      orientations.delete(key);
      return false;
    }
    const verifiable =
      entry.graph !== null &&
      isGraphIdentity(identity.graph) &&
      entry.stamp !== null &&
      entry.heads !== null &&
      identity.heads !== null;
    if (!verifiable && entry.turn !== scope.turn) {
      orientations.delete(key);
      return false;
    }
    remember(key, entry);
    return true;
  }

  async function keepsValidOrientation(
    scope: ClaudeCodeGraphOrientationScope,
    key: string,
  ): Promise<boolean> {
    const previous = orientations.get(key);
    if (previous === undefined) return false;
    if (await revalidateOrientation(scope, key, previous, false)) return true;
    return orientations.has(key);
  }

  async function isClaudeCodeGraphOrientationCurrent(
    scope: ClaudeCodeGraphOrientationScope,
  ): Promise<boolean> {
    const key = orientationKey(scope);
    const entry = orientations.get(key);
    if (!entry) return false;
    return revalidateOrientation(scope, key, entry, true);
  }

  function rememberSteering(key: string, change: Partial<SteeredChat>): void {
    const previous = steeredChats.get(key);
    steeredChats.delete(key);
    steeredChats.set(key, {
      denied: false,
      advisedTurn: undefined,
      ...previous,
      ...change,
    });
    if (steeredChats.size > MAX_ORIENTED_CHATS) {
      const oldest = steeredChats.keys().next().value;
      if (oldest !== undefined) steeredChats.delete(oldest);
    }
  }

  async function steerClaudeCodeGraphToolUse(
    scope: ClaudeCodeGraphOrientationScope,
    input: ClaudeCodeGraphPreToolUseInput & { orientationBlocked: boolean },
  ): Promise<ClaudeCodeGraphSteering | undefined> {
    const steering = await buildClaudeCodeGraphPreToolUseContext(input);
    if (!steering || (await isClaudeCodeGraphOrientationCurrent(scope)))
      return undefined;
    const key = orientationKey(scope);
    const chat = steeredChats.get(key);
    if (steering.blocks && !input.orientationBlocked && !chat?.denied) {
      rememberSteering(key, { denied: true, advisedTurn: scope.turn });
      return { decision: 'deny', context: steering.denial };
    }
    if (chat?.advisedTurn === scope.turn) return undefined;
    rememberSteering(key, { advisedTurn: scope.turn });
    return { decision: 'advise', context: steering.advice };
  }
  return {
    beginToolCall: beginClaudeCodeGraphToolCall,
    recordOrientation: recordClaudeCodeGraphOrientation,
    steerToolUse: steerClaudeCodeGraphToolUse,
  };
}
