import type {
  BrowserRectangle,
  BrowserThemeMode,
} from '@canopy/execution-engine/types/browser';
import type { FrameRegistry, NodeIdentity } from './frame-registry';

export interface PageModelStyleRead {
  display: string;
  visibility: string;
}

export type ControlHistory = 'never' | 'was' | 'unknown';

export type TrackerScope = 'light' | 'shadow';

export type TrackerMemory = 'none' | 'some' | 'unknown';

export interface PageModelDeps {
  send(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown>;
  registry: FrameRegistry;
  isPasswordEverSeen(
    frameId: string,
    sessionId: string,
    backendNodeIds: number[],
    purpose?: 'scope' | 'remembered',
  ): Promise<boolean[]>;
  readStyles?(
    frameId: string,
    sessionId: string,
    backendNodeIds: number[],
  ): Promise<Array<PageModelStyleRead | undefined> | undefined>;
  mainWorldContextId?(frameId: string, sessionId: string): number | undefined;
  controlHistory?(
    frameId: string,
    sessionId: string,
    scope: TrackerScope,
    backendNodeIds: number[],
  ): Promise<ControlHistory[] | undefined>;
  controlHistorySummary?(
    frameId: string,
    sessionId: string,
    scope: TrackerScope,
  ): Promise<TrackerMemory>;
  now(): number;
  signal?: AbortSignal;
}

export interface PageModelNode {
  identity: NodeIdentity;
  nodeId: number;
  nodeType: number;
  frameRef: string;
  inShadowRoot: boolean;
  shadowRootType?: 'open' | 'closed';
  scopeNodeId: number;
  tagName: string;
  attributes: Record<string, string>;
  computedStyles: Record<string, string>;
  styleUnknown?: boolean;
  hidden: boolean;
  bounds: BrowserRectangle;
  inViewport: boolean;
  value?: string;
  valueUnknown?: boolean;
  checked?: boolean;
  selected?: boolean;
  optionValue?: string;
  isAriaOption?: true;
  text: string;
  labelText: string;
  nameText?: string;
  ownText: string;
  fullText?: string;
  secret: boolean;
  insideSecretSelect: boolean;
  hasSecretDescendant: boolean;
  parentIndex?: number;
  childIndexes: number[];
  childFrameId?: string;
}

export interface PageModelFrame {
  frameId: string;
  frameRef: string;
  sessionId: string;
  loaderId: string;
  url: string;
  baseURL?: string;
  parentFrameId?: string;
  ownerNodeIndex?: number;
  queryRootNodeIds: number[];
  depth: number;
  viewportTransform: { x: number; y: number; scaleX: number; scaleY: number };
  clip: BrowserRectangle;
}

export interface FrameCoverage {
  frameRef: string;
  url: string;
  status: 'included' | 'omitted';
  reason?: string;
}

export interface PageModelAccessibilityNode {
  frameId: string;
  backendNodeId?: number;
  role?: string;
  name?: string;
}

export interface PageModelListenerResult {
  sessionId: string;
  frameId: string;
  backendNodeIds: number[];
  skipped?: string;
}

export interface BrowserPageModel {
  nodes: PageModelNode[];
  frames: PageModelFrame[];
  coverage: FrameCoverage[];
  registry: FrameRegistry;
  capturedAt: string;
  page: {
    browserId: string;
    runtimeGeneration?: number;
    url: string;
    title: string;
    viewport: { width: number; height: number; deviceScaleFactor: number };
    themeMode: BrowserThemeMode;
    telemetry?: {
      viewport: { width: number; height: number };
      scroll: { x: number; y: number; maxX: number; maxY: number };
    };
  };
  accessibility: PageModelAccessibilityNode[];
  listeners: PageModelListenerResult[];
  styleSupplement: {
    candidates: number;
    read: number;
    skipped: number;
    reason?: 'cap' | 'error' | 'cap_and_error';
  };
  trackerHistory: {
    inputs: number;
    queried: number;
    never: number;
    was: number;
    calls: number;
    summaries: number;
    durationMs: number;
  };
  timings: {
    extractionMs: number;
    assemblyMs: number;
    accessibilityMs: number;
    listenersMs: number;
    styleSupplementMs: number;
    totalMs: number;
  };
}

export interface PageModelCacheKey {
  domEventRevision: number;
  navigationSequence: number;
  actionSequence: number;
}
