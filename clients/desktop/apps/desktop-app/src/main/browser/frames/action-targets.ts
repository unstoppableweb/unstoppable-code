import { randomUUID } from 'node:crypto';
import {
  decodeBoxModel,
  decodeFrameOwnerBackendNodeId,
  isCDPRecord,
  readCDPArray,
  readCDPInteger,
  readCDPString,
} from './cdp-decode';
import type { ExecutionContexts } from './execution-contexts';
import { frameMappingOf } from './frame-geometry';
import type {
  FrameRegistry,
  NodeIdentity,
  RegisteredFrame,
} from './frame-registry';
import {
  HOST_WORLD_NAME,
  nodeAtViewportPoint,
  releaseObjectGroup,
  remoteObjectId,
  remoteValue,
  resolveNodeObject,
  type HostSend,
} from './host-cdp';
import {
  LocatorRequestError,
  matchLocator,
  resolveFrameScope,
} from './locator-requests';
import type { BrowserPageModel, PageModelNode } from './model-types';

export type ActionTargetRequest =
  | { kind: 'ref'; ref: string }
  | { kind: 'locator'; locator: string; frame?: string }
  | { kind: 'point'; x: number; y: number }
  | { kind: 'focused' }
  | { kind: 'page' }
  | { kind: 'text'; text: string; frame?: string };

export interface ResolvedActionTarget {
  identity: NodeIdentity;
  frameRef: string;
  ref?: string;
  objectId: string;
  objectGroup: string;
  outOfProcess: boolean;
  point?: { x: number; y: number };
  scrollNode?: number;
}

export type ActionTargetResolution =
  | { status: 'found'; target: ResolvedActionTarget }
  | {
      status:
        | 'target_stale'
        | 'target_not_found'
        | 'target_ambiguous'
        | 'frame_unavailable'
        | 'invalid_locator';
      message: string;
    };

export interface FrameHop {
  sessionId: string;
  frameId: string;
  ownerBackendNodeId: number;
  point: { x: number; y: number };
}

export type AncestorMapping =
  | { status: 'mapped'; hops: FrameHop[] }
  | { status: 'frame_unavailable' | 'owner_transformed' };

export interface ActionTargetDeps {
  send: HostSend;
  registry: FrameRegistry;
  contexts: ExecutionContexts;
}

const MAX_CANDIDATES = 5;
const MAX_FRAME_LEVELS = 6;

export const CONNECTED_FUNCTION =
  'function() { const owner = this.ownerDocument; return this.isConnected === true && !!owner && !!owner.defaultView && owner.defaultView.document === owner; }';

const ACTIVE_ELEMENT_EXPRESSION = 'document.activeElement';

const ROOT_ACTIVE_ELEMENT_FUNCTION =
  'function() { return this.activeElement; }';

const MAX_SHADOW_LEVELS = 32;

function failure(
  status: 'target_stale' | 'target_not_found' | 'frame_unavailable',
  message: string,
): ActionTargetResolution {
  return { status, message };
}

const STALE = failure(
  'target_stale',
  'The target reference is no longer available.',
);
const NOT_FOUND = failure('target_not_found', 'No element matched the target.');
const FRAME_UNAVAILABLE = failure(
  'frame_unavailable',
  'The frame is not available.',
);

async function retain(
  deps: ActionTargetDeps,
  identity: NodeIdentity,
): Promise<ActionTargetResolution> {
  const frame = deps.registry.getFrame(identity.frameId);
  if (
    !frame ||
    frame.sessionId !== identity.sessionId ||
    frame.loaderId !== identity.loaderId
  ) {
    return STALE;
  }
  const objectGroup = `canopy-action-target-${randomUUID()}`;
  try {
    const objectId = await resolveNodeObject(
      deps.send,
      identity.sessionId,
      identity.backendNodeId,
      objectGroup,
    );
    if (!objectId) throw new Error('Unresolved target.');
    const connected = remoteValue(
      await deps.send(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: CONNECTED_FUNCTION,
          returnByValue: true,
        },
        identity.sessionId,
      ),
    );
    if (connected !== true) throw new Error('Detached target.');
    let ref: string | undefined;
    try {
      ref = deps.registry.mintRef(identity);
    } catch {
      ref = undefined;
    }
    return {
      status: 'found',
      target: {
        identity: { ...identity },
        frameRef: frame.frameRef,
        ...(ref === undefined ? {} : { ref }),
        objectId,
        objectGroup,
        outOfProcess: identity.sessionId !== '',
      },
    };
  } catch {
    releaseObjectGroup(deps.send, objectGroup, [identity.sessionId]);
    return STALE;
  }
}

export function resolveRefTarget(
  deps: ActionTargetDeps,
  ref: string,
): Promise<ActionTargetResolution> {
  const identity = deps.registry.resolveRef(ref.trim());
  return identity ? retain(deps, identity) : Promise.resolve(STALE);
}

export async function resolveLocatorTarget(
  deps: ActionTargetDeps,
  model: BrowserPageModel,
  locator: string,
  frame?: string,
): Promise<ActionTargetResolution> {
  const frames =
    frame === undefined
      ? model.frames
      : await resolveFrameScope(model, deps, frame);
  if (!frames) return FRAME_UNAVAILABLE;
  let matches: NodeIdentity[];
  try {
    matches = await matchLocator(model, deps, locator, frames, 'target');
  } catch (error) {
    if (error instanceof LocatorRequestError) {
      return { status: 'invalid_locator', message: error.message };
    }
    throw error;
  }
  const [first] = matches;
  if (!first) return NOT_FOUND;
  if (matches.length === 1) return retain(deps, first);
  const frameRefs = new Set<string>();
  for (const identity of matches.slice(0, MAX_CANDIDATES)) {
    const node = model.nodes.find(
      (candidate) =>
        candidate.identity.sessionId === identity.sessionId &&
        candidate.identity.backendNodeId === identity.backendNodeId,
    );
    if (node) frameRefs.add(node.frameRef);
  }
  return {
    status: 'target_ambiguous',
    message: `The locator matched ${matches.length} elements${frameRefs.size > 1 ? ` in frames ${Array.from(frameRefs).join(', ')}` : ''}.`,
  };
}

interface DescribedNode {
  backendNodeId: number;
  nodeType: number;
  childFrameId?: string;
  shadowRootBackendNodeId?: number;
  pseudo?: true;
}

function describedNode(response: unknown): DescribedNode | undefined {
  if (!isCDPRecord(response) || !isCDPRecord(response.node)) return undefined;
  const node = response.node;
  const backendNodeId = readCDPInteger(node.backendNodeId);
  const nodeType = readCDPInteger(node.nodeType);
  if (backendNodeId === undefined || nodeType === undefined) return undefined;
  const childFrameId = readCDPString(node.frameId);
  let shadowRootBackendNodeId: number | undefined;
  for (const root of readCDPArray(node.shadowRoots) ?? []) {
    if (!isCDPRecord(root)) continue;
    if (root.shadowRootType !== 'open' && root.shadowRootType !== 'closed')
      continue;
    shadowRootBackendNodeId = readCDPInteger(root.backendNodeId);
    break;
  }
  return {
    backendNodeId,
    nodeType,
    ...(childFrameId === undefined ? {} : { childFrameId }),
    ...(shadowRootBackendNodeId === undefined
      ? {}
      : { shadowRootBackendNodeId }),
    ...(readCDPString(node.pseudoType) === undefined ? {} : { pseudo: true }),
  };
}

async function generatedContentOwner(
  deps: ActionTargetDeps,
  sessionId: string,
  backendNodeId: number,
): Promise<DescribedNode | undefined> {
  const group = `canopy-point-owner-${randomUUID()}`;
  try {
    let current = backendNodeId;
    for (let level = 0; level < 3; level += 1) {
      const objectId = await resolveNodeObject(
        deps.send,
        sessionId,
        current,
        group,
      );
      if (!objectId) return undefined;
      const parent = remoteObjectId(
        await deps.send(
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration:
              'function() { return this.parentElement ?? this.element ?? null; }',
            objectGroup: group,
          },
          sessionId,
        ),
      );
      if (!parent) return undefined;
      const node = describedNode(
        await deps.send('DOM.describeNode', { objectId: parent }, sessionId),
      );
      if (!node?.pseudo) return node;
      current = node.backendNodeId;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    releaseObjectGroup(deps.send, group, [sessionId]);
  }
}

export async function showsChildDocument(
  deps: ActionTargetDeps,
  sessionId: string,
  backendNodeId: number,
  ownFrameId: string,
): Promise<boolean> {
  const node = describedNode(
    await deps
      .send('DOM.describeNode', { backendNodeId }, sessionId)
      .catch(() => undefined),
  );
  return (
    node === undefined ||
    (node.childFrameId !== undefined && node.childFrameId !== ownFrameId)
  );
}

export async function hostsShadowRoot(
  deps: ActionTargetDeps,
  sessionId: string,
  objectId: string,
): Promise<boolean> {
  const node = describedNode(
    await deps
      .send('DOM.describeNode', { objectId }, sessionId)
      .catch(() => undefined),
  );
  return node === undefined || node.shadowRootBackendNodeId !== undefined;
}

function outOfProcessChild(
  deps: ActionTargetDeps,
  node: DescribedNode,
  sessionId: string,
): RegisteredFrame | undefined {
  if (node.childFrameId === undefined) return undefined;
  const child = deps.registry.getFrame(node.childFrameId);
  return child && child.sessionId !== sessionId ? child : undefined;
}

export async function resolvePointTarget(
  deps: ActionTargetDeps,
  x: number,
  y: number,
): Promise<ActionTargetResolution> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return NOT_FOUND;
  let sessionId = '';
  let point = { x, y };
  for (let level = 0; level < MAX_FRAME_LEVELS; level += 1) {
    const hit = await nodeAtViewportPoint(deps.send, sessionId, point);
    if (!hit?.frameId) return NOT_FOUND;
    const { frameId } = hit;
    const hitNode = describedNode(
      await deps
        .send(
          'DOM.describeNode',
          { backendNodeId: hit.backendNodeId },
          sessionId,
        )
        .catch(() => undefined),
    );
    const node = hitNode?.pseudo
      ? await generatedContentOwner(deps, sessionId, hitNode.backendNodeId)
      : hitNode;
    if (!node || node.nodeType !== 1) return NOT_FOUND;
    const { backendNodeId } = node;
    const child = outOfProcessChild(deps, node, sessionId);
    if (child) {
      const box = decodeBoxModel(
        await deps
          .send('DOM.getBoxModel', { backendNodeId }, sessionId)
          .catch(() => undefined),
      );
      const mapping = box ? frameMappingOf(box) : undefined;
      if (!mapping || mapping === 'transformed') return FRAME_UNAVAILABLE;
      const local = {
        x: (point.x - mapping.originX) / mapping.scaleX,
        y: (point.y - mapping.originY) / mapping.scaleY,
      };
      const inside =
        local.x >= 0 &&
        local.y >= 0 &&
        local.x * mapping.scaleX < mapping.width &&
        local.y * mapping.scaleY < mapping.height;
      if (inside) {
        sessionId = child.sessionId;
        point = local;
        continue;
      }
    }
    const frame = deps.registry.getFrame(frameId);
    if (!frame || frame.sessionId !== sessionId || !frame.loaderId) {
      return FRAME_UNAVAILABLE;
    }
    const result = await retain(deps, {
      sessionId,
      frameId,
      loaderId: frame.loaderId,
      backendNodeId: node.backendNodeId,
    });
    if (result.status === 'found') result.target.point = { ...point };
    return result;
  }
  return FRAME_UNAVAILABLE;
}

export async function hostWorldContext(
  deps: ActionTargetDeps,
  frameId: string,
  sessionId: string,
  fresh = false,
): Promise<number | undefined> {
  const existing = fresh
    ? undefined
    : deps.contexts.named(frameId, sessionId, HOST_WORLD_NAME)[0];
  if (existing !== undefined) return existing;
  const created = await deps
    .send(
      'Page.createIsolatedWorld',
      { frameId, worldName: HOST_WORLD_NAME },
      sessionId,
    )
    .catch(() => undefined);
  return isCDPRecord(created)
    ? readCDPInteger(created.executionContextId)
    : undefined;
}

async function focusInShadowRoots(
  deps: ActionTargetDeps,
  sessionId: string,
  contextId: number,
  objectId: string,
  group: string,
): Promise<DescribedNode | undefined> {
  let current = objectId;
  for (let level = 0; level < MAX_SHADOW_LEVELS; level += 1) {
    const node = describedNode(
      await deps
        .send(
          'DOM.describeNode',
          { objectId: current, depth: 1, pierce: true },
          sessionId,
        )
        .catch(() => undefined),
    );
    if (!node || node.nodeType !== 1) return undefined;
    if (node.shadowRootBackendNodeId === undefined) return node;
    const root = await resolveNodeObject(
      deps.send,
      sessionId,
      node.shadowRootBackendNodeId,
      group,
      contextId,
    ).catch(() => undefined);
    if (!root) return undefined;
    const response = await deps
      .send(
        'Runtime.callFunctionOn',
        {
          objectId: root,
          functionDeclaration: ROOT_ACTIVE_ELEMENT_FUNCTION,
          objectGroup: group,
        },
        sessionId,
      )
      .catch(() => undefined);
    if (
      !isCDPRecord(response) ||
      response.exceptionDetails !== undefined ||
      !isCDPRecord(response.result)
    )
      return undefined;
    if (response.result.subtype === 'null') return node;
    const inner = remoteObjectId(response);
    if (!inner) return undefined;
    current = inner;
  }
  return undefined;
}

export async function resolveFocusedTarget(
  deps: ActionTargetDeps,
): Promise<ActionTargetResolution> {
  let frame = deps.registry
    .frames()
    .find((candidate) => candidate.sessionId === '' && !candidate.parentId);
  const group = `canopy-focus-${randomUUID()}`;
  const sessions = new Set<string>();
  try {
    for (let level = 0; frame && level < MAX_FRAME_LEVELS; level += 1) {
      sessions.add(frame.sessionId);
      const contextId = await hostWorldContext(
        deps,
        frame.frameId,
        frame.sessionId,
      );
      if (contextId === undefined) return NOT_FOUND;
      const objectId = remoteObjectId(
        await deps
          .send(
            'Runtime.evaluate',
            {
              expression: ACTIVE_ELEMENT_EXPRESSION,
              contextId,
              objectGroup: group,
            },
            frame.sessionId,
          )
          .catch(() => undefined),
      );
      if (!objectId) return NOT_FOUND;
      const node = await focusInShadowRoots(
        deps,
        frame.sessionId,
        contextId,
        objectId,
        group,
      );
      if (!node) return NOT_FOUND;
      const child =
        node.childFrameId === undefined || node.childFrameId === frame.frameId
          ? undefined
          : deps.registry.getFrame(node.childFrameId);
      if (child?.loaderId) {
        frame = child;
        continue;
      }
      if (!frame.loaderId) return FRAME_UNAVAILABLE;
      return await retain(deps, {
        sessionId: frame.sessionId,
        frameId: frame.frameId,
        loaderId: frame.loaderId,
        backendNodeId: node.backendNodeId,
      });
    }
    return NOT_FOUND;
  } finally {
    releaseObjectGroup(deps.send, group, sessions);
  }
}

export async function mapToAncestors(
  deps: ActionTargetDeps,
  identity: NodeIdentity,
  point: { x: number; y: number },
): Promise<AncestorMapping> {
  const hops: FrameHop[] = [];
  let frame = deps.registry.getFrame(identity.frameId);
  if (!frame || frame.sessionId !== identity.sessionId) {
    return { status: 'frame_unavailable' };
  }
  let current = { ...point };
  for (let level = 0; level <= MAX_FRAME_LEVELS; level += 1) {
    while (frame.parentId !== undefined) {
      const parent = deps.registry.getFrame(frame.parentId);
      if (!parent) return { status: 'frame_unavailable' };
      if (parent.sessionId !== frame.sessionId) break;
      frame = parent;
    }
    if (frame.parentId === undefined) return { status: 'mapped', hops };
    const parent = deps.registry.getFrame(frame.parentId);
    if (!parent) return { status: 'frame_unavailable' };
    const ownerBackendNodeId = decodeFrameOwnerBackendNodeId(
      await deps
        .send('DOM.getFrameOwner', { frameId: frame.frameId }, parent.sessionId)
        .catch(() => undefined),
    );
    if (ownerBackendNodeId === undefined)
      return { status: 'frame_unavailable' };
    const box = decodeBoxModel(
      await deps
        .send(
          'DOM.getBoxModel',
          { backendNodeId: ownerBackendNodeId },
          parent.sessionId,
        )
        .catch(() => undefined),
    );
    const mapping = box ? frameMappingOf(box) : undefined;
    if (mapping === 'transformed') return { status: 'owner_transformed' };
    if (!mapping) return { status: 'frame_unavailable' };
    current = {
      x: mapping.originX + mapping.scaleX * current.x,
      y: mapping.originY + mapping.scaleY * current.y,
    };
    hops.push({
      sessionId: parent.sessionId,
      frameId: frame.frameId,
      ownerBackendNodeId,
      point: { ...current },
    });
    frame = parent;
  }
  return { status: 'frame_unavailable' };
}

export async function releaseActionTarget(
  deps: ActionTargetDeps,
  target: ResolvedActionTarget,
): Promise<void> {
  await deps
    .send(
      'Runtime.releaseObjectGroup',
      { objectGroup: target.objectGroup },
      target.identity.sessionId,
    )
    .catch(() => undefined);
}

export function normalizeTextQuery(query: string): string {
  return query.replace(/\s+/g, ' ').trim().toLowerCase();
}

export async function resolveTextTarget(
  deps: ActionTargetDeps,
  model: BrowserPageModel,
  query: string,
  scope?: string,
): Promise<ActionTargetResolution> {
  const frames =
    scope === undefined
      ? model.frames
      : await resolveFrameScope(model, deps, scope);
  if (!frames) return FRAME_UNAVAILABLE;
  const allowed = new Set(frames.map((frame) => frame.frameId));
  const needle = normalizeTextQuery(query);
  const sameCase = query.replace(/\s+/g, ' ').trim();
  let best:
    | { node: PageModelNode; parent: PageModelNode; rank: number }
    | undefined;
  for (const node of model.nodes) {
    if (
      node.nodeType !== 3 ||
      node.secret ||
      node.insideSecretSelect ||
      node.fullText === undefined ||
      !allowed.has(node.identity.frameId)
    )
      continue;
    const text = node.fullText.replace(/\s+/g, ' ').trim();
    if (!text.toLowerCase().includes(needle)) continue;
    const rank =
      text.toLowerCase() === needle ? 0 : text.includes(sameCase) ? 1 : 2;
    if (best && best.rank <= rank) continue;
    let parent = model.nodes[node.parentIndex ?? -1];
    while (parent?.nodeType === 11)
      parent = model.nodes[parent.parentIndex ?? -1];
    if (
      !parent ||
      parent.nodeType !== 1 ||
      parent.hidden ||
      parent.secret ||
      parent.insideSecretSelect
    )
      continue;
    best = { node, parent, rank };
    if (rank === 0) break;
  }
  if (!best) return NOT_FOUND;
  const held = await retain(deps, best.parent.identity);
  if (held.status === 'found')
    held.target.scrollNode = best.node.identity.backendNodeId;
  return held;
}

export async function resolvePageTarget(
  deps: ActionTargetDeps,
): Promise<ActionTargetResolution> {
  const root = deps.registry
    .frames()
    .find((frame) => frame.sessionId === '' && frame.parentId === undefined);
  if (!root?.loaderId) return FRAME_UNAVAILABLE;
  const loader = root.loaderId;
  const group = `canopy-page-target-${randomUUID()}`;
  try {
    const contextId = await hostWorldContext(deps, root.frameId, '');
    if (contextId === undefined) return FRAME_UNAVAILABLE;
    const objectId = remoteObjectId(
      await deps.send(
        'Runtime.evaluate',
        {
          expression: 'document.scrollingElement || document.documentElement',
          contextId,
          objectGroup: group,
        },
        '',
      ),
    );
    if (!objectId) return NOT_FOUND;
    const described = describedNode(
      await deps.send('DOM.describeNode', { objectId }, ''),
    );
    if (!described || deps.registry.getFrame(root.frameId)?.loaderId !== loader)
      return FRAME_UNAVAILABLE;
    return await retain(deps, {
      sessionId: '',
      frameId: root.frameId,
      loaderId: loader,
      backendNodeId: described.backendNodeId,
    });
  } finally {
    releaseObjectGroup(deps.send, group, ['']);
  }
}
