import type { ResourceOwner } from '../resource-owner';

export const PLAN_DIAGRAM_SCHEMA_VERSION = 1 as const;

export interface PlanAnchor {
  headingPath?: string[];
  quote?: string;
}

export type PlanGraphNodeKind = 'phase' | 'task';

export interface PlanGraphNode {
  id: string;
  kind: PlanGraphNodeKind;
  title: string;
  description: string;
  parentId?: string;
  planAnchor: PlanAnchor;
  files?: string[];
  detail?: string;
}

export type PlanGraphEdgeKind = 'depends-on' | 'sequence';

export interface PlanGraphEdge {
  from: string;
  to: string;
  kind: PlanGraphEdgeKind;
}

export interface ParsedPlanGraph {
  schemaVersion: typeof PLAN_DIAGRAM_SCHEMA_VERSION;
  nodes: PlanGraphNode[];
  edges: PlanGraphEdge[];
}

export interface LogicNode {
  id: string;
  label: string;
  detail?: string;
  planNodeIds?: string[];
  files?: string[];
}

export interface LogicEdge {
  from: string;
  to: string;
  label?: string;
}

export interface LogicFlow {
  nodes: LogicNode[];
  edges: LogicEdge[];
}

export type LogicChangeType = 'added' | 'removed' | 'changed';

export interface LogicChange {
  nodeId: string;
  type: LogicChangeType;
  note?: string;
}

export interface LogicDiffDiagram {
  schemaVersion: typeof PLAN_DIAGRAM_SCHEMA_VERSION;
  current: LogicFlow;
  planned: LogicFlow;
  changes: LogicChange[];
}

export type DataModelFieldKind =
  | 'primary'
  | 'foreign'
  | 'unique'
  | 'indexed'
  | 'regular';

export interface DataModelField {
  id: string;
  name: string;
  type?: string;
  nullable?: boolean;
  kind?: DataModelFieldKind;
  detail?: string;
}

export interface DataModelEntity {
  id: string;
  name: string;
  kind?: 'table' | 'model' | 'collection' | 'entity';
  detail?: string;
  fields: DataModelField[];
  planNodeIds?: string[];
  files?: string[];
}

export type DataModelCardinality =
  | 'one-to-one'
  | 'one-to-many'
  | 'many-to-one'
  | 'many-to-many'
  | 'unknown';

export interface DataModelRelationship {
  id: string;
  from: string;
  to: string;
  label?: string;
  cardinality?: DataModelCardinality;
  detail?: string;
  fields?: string[];
}

export interface DataModelGraph {
  entities: DataModelEntity[];
  relationships: DataModelRelationship[];
}

export type DataModelChangeTarget = 'entity' | 'field' | 'relationship';
export type DataModelChangeType = 'added' | 'removed' | 'changed';

interface DataModelChangeBase {
  id: string;
  type: DataModelChangeType;
  note?: string;
}

export interface DataModelEntityChange extends DataModelChangeBase {
  target: 'entity';
  entityId: string;
}

export interface DataModelFieldChange extends DataModelChangeBase {
  target: 'field';
  entityId: string;
  fieldId: string;
}

export interface DataModelRelationshipChange extends DataModelChangeBase {
  target: 'relationship';
  relationshipId: string;
}

export type DataModelChange =
  | DataModelEntityChange
  | DataModelFieldChange
  | DataModelRelationshipChange;

export interface DataModelDiffDiagram {
  schemaVersion: typeof PLAN_DIAGRAM_SCHEMA_VERSION;
  current: DataModelGraph;
  planned: DataModelGraph;
  changes: DataModelChange[];
}

export interface DataModelDiffGenerationResult {
  schemaVersion: typeof PLAN_DIAGRAM_SCHEMA_VERSION;
  applicable: boolean;
  reason?: string;
  diagram?: DataModelDiffDiagram;
}

export type PlanDiagramStatus =
  | 'pending'
  | 'generating'
  | 'ready'
  | 'stale'
  | 'error';

export interface PlanDiagramArtifact<T> {
  data: T | null;
  derivedFromRevision: number;
  status: PlanDiagramStatus;
  generatedAt?: string;
  error?: string;
}

export interface PlanDiagramArtifacts {
  sequence?: PlanDiagramArtifact<ParsedPlanGraph>;
  logicDiff?: PlanDiagramArtifact<LogicDiffDiagram>;
  dataModelDiff?: PlanDiagramArtifact<DataModelDiffDiagram>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DIAGRAM_STATUSES: readonly PlanDiagramStatus[] = [
  'pending',
  'generating',
  'ready',
  'stale',
  'error',
];

export function isPlanDiagramArtifacts(
  value: unknown,
): value is PlanDiagramArtifacts {
  if (!isRecord(value)) return false;
  for (const key of ['sequence', 'logicDiff', 'dataModelDiff'] as const) {
    const artifact = value[key];
    if (artifact === undefined) continue;
    if (!isRecord(artifact)) return false;
    if (
      typeof artifact.derivedFromRevision !== 'number' ||
      typeof artifact.status !== 'string' ||
      !DIAGRAM_STATUSES.some((s) => s === artifact.status) ||
      !('data' in artifact)
    ) {
      return false;
    }
  }
  return true;
}

export function isParsedPlanGraph(value: unknown): value is ParsedPlanGraph {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === PLAN_DIAGRAM_SCHEMA_VERSION &&
    Array.isArray(value.nodes) &&
    Array.isArray(value.edges)
  );
}

export function isLogicDiffDiagram(value: unknown): value is LogicDiffDiagram {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === PLAN_DIAGRAM_SCHEMA_VERSION &&
    isRecord(value.current) &&
    isRecord(value.planned) &&
    Array.isArray(value.changes)
  );
}

const DATA_MODEL_FIELD_KINDS: readonly DataModelFieldKind[] = [
  'primary',
  'foreign',
  'unique',
  'indexed',
  'regular',
];

const DATA_MODEL_ENTITY_KINDS = [
  'table',
  'model',
  'collection',
  'entity',
] as const;

const DATA_MODEL_CARDINALITIES: readonly DataModelCardinality[] = [
  'one-to-one',
  'one-to-many',
  'many-to-one',
  'many-to-many',
  'unknown',
];

const DATA_MODEL_CHANGE_TYPES: readonly DataModelChangeType[] = [
  'added',
  'removed',
  'changed',
];

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalStringArray(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
  );
}

function isDataModelField(value: unknown): value is DataModelField {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    isOptionalString(value.type) &&
    (value.nullable === undefined || typeof value.nullable === 'boolean') &&
    (value.kind === undefined ||
      DATA_MODEL_FIELD_KINDS.some((kind) => kind === value.kind)) &&
    isOptionalString(value.detail)
  );
}

function isDataModelEntity(value: unknown): value is DataModelEntity {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    (value.kind === undefined ||
      DATA_MODEL_ENTITY_KINDS.some((kind) => kind === value.kind)) &&
    isOptionalString(value.detail) &&
    Array.isArray(value.fields) &&
    value.fields.every(isDataModelField) &&
    isOptionalStringArray(value.planNodeIds) &&
    isOptionalStringArray(value.files)
  );
}

function isDataModelRelationship(
  value: unknown,
): value is DataModelRelationship {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.from === 'string' &&
    typeof value.to === 'string' &&
    isOptionalString(value.label) &&
    (value.cardinality === undefined ||
      DATA_MODEL_CARDINALITIES.some(
        (cardinality) => cardinality === value.cardinality,
      )) &&
    isOptionalString(value.detail) &&
    isOptionalStringArray(value.fields)
  );
}

function isDataModelGraph(value: unknown): value is DataModelGraph {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.entities) &&
    value.entities.every(isDataModelEntity) &&
    Array.isArray(value.relationships) &&
    value.relationships.every(isDataModelRelationship)
  );
}

function isDataModelChange(value: unknown): value is DataModelChange {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string') return false;
  if (!DATA_MODEL_CHANGE_TYPES.some((type) => type === value.type)) {
    return false;
  }
  if (!isOptionalString(value.note)) return false;

  if (value.target === 'entity') {
    return typeof value.entityId === 'string';
  }
  if (value.target === 'field') {
    return (
      typeof value.entityId === 'string' && typeof value.fieldId === 'string'
    );
  }
  if (value.target === 'relationship') {
    return typeof value.relationshipId === 'string';
  }
  return false;
}

export function isDataModelDiffDiagram(
  value: unknown,
): value is DataModelDiffDiagram {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === PLAN_DIAGRAM_SCHEMA_VERSION &&
    isDataModelGraph(value.current) &&
    isDataModelGraph(value.planned) &&
    Array.isArray(value.changes) &&
    value.changes.every(isDataModelChange)
  );
}

export function isDataModelDiffGenerationResult(
  value: unknown,
): value is DataModelDiffGenerationResult {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== PLAN_DIAGRAM_SCHEMA_VERSION) return false;
  if (typeof value.applicable !== 'boolean') return false;
  if (value.reason !== undefined && typeof value.reason !== 'string') {
    return false;
  }
  if (value.applicable === true) {
    return isDataModelDiffDiagram(value.diagram);
  }
  return value.diagram === undefined || isRecord(value.diagram);
}

export const PLAN_SHARE_SCOPES = ['private', 'team', 'organization'] as const;
export type PlanShareScope = (typeof PLAN_SHARE_SCOPES)[number];

export const SHARED_PLAN_API_VERSION = 1;

export const MAX_SHARED_PLAN_CONTENT_BYTES = 1024 * 1024;

export const MAX_SHARED_PLAN_DIAGRAMS_BYTES = 5 * 1024 * 1024;

export const MAX_SHARED_PLAN_REPOSITORIES = 100;

export const MAX_SHARED_PLAN_REPOSITORY_FIELD_BYTES = 2048;

export type SharedPlanReviewStatus = 'pending' | 'approved' | 'dismissed';

export interface SharedPlanRepositoryRef {
  repoId: string;
  repoName: string;
  remoteUrl: string | null;
  branch: string | null;
  commitSha: string | null;
  defaultBranch: string | null;
}

export type PlanCommentAuthorKind = 'user' | 'agent' | 'remote';

export interface PlanCommentRemoteAuthor {
  userId: string;
  displayName: string | null;
}

export interface PlanCommentAnchor {
  quote: string;
  renderedText?: string;
  lineStart?: number;
  lineEnd?: number;
  planNodeId?: string;
  headingPath?: string[];
  unanchored?: boolean;
  source?: 'document' | 'diagram';
  diagramKind?: 'sequence' | 'logicDiff' | 'dataModelDiff';
}

export type PlanCommentThreadStatus = 'open' | 'resolved';
export type PlanCommentAnchorState = 'matched' | 'outdated';

export interface WirePlanComment {
  id: string;
  author: PlanCommentAuthorKind;
  remoteAuthor?: PlanCommentRemoteAuthor;
  body: string;
  createdAt: string;
}

export interface WirePlanCommentThread {
  id: string;
  status: PlanCommentThreadStatus;
  createdAt: string;
  anchor: PlanCommentAnchor;
  anchorState: PlanCommentAnchorState;
  comments: WirePlanComment[];
}

export interface SharedPlanCreateRequest {
  clientLocalPlanId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  title: string;
  content: string;
  source: string;
  reviewStatus: SharedPlanReviewStatus;
  localRevisionNumber: number;
  localCreatedAt: string;
  localUpdatedAt: string;
  diagrams?: PlanDiagramArtifacts;
  repositories: SharedPlanRepositoryRef[];
  snapshotHash: string;
  commentThreads?: WirePlanCommentThread[];
  shareScope?: PlanShareScope;
  teamId?: string;
  organizationId?: string;
}

export interface SharedPlanUpdateRequest extends Omit<
  SharedPlanCreateRequest,
  'shareScope' | 'teamId' | 'organizationId'
> {
  expectedSnapshotHash: string;
}

export { stableStringify } from '../lib/stable-stringify';
export { derivePlanTitle } from './plan-title';

export type SharedPlanOwner = ResourceOwner;

export interface SharedPlanActor {
  id: string;
  name: string | null;
  email: string | null;
}

export interface SharedPlanSummary {
  id: string;
  title: string;
  contentHash: string;
  diagramsHash: string;
  snapshotHash: string;
  localRevisionNumber: number;
  remoteRevisionNumber: number;
  repositories: SharedPlanRepositoryRef[];
  shareScope: PlanShareScope;
  owner: SharedPlanOwner;
  createdBy: SharedPlanActor;
  createdAt: string;
  updatedAt: string;
  canUpdate: boolean;
  canDelete: boolean;
}

export interface SharedPlanDetail extends SharedPlanSummary {
  content: string;
  diagrams?: PlanDiagramArtifacts;
  commentThreads: WirePlanCommentThread[];
}

export interface SharedPlanUnshareResult {
  unshared: boolean;
}

export interface ApprovedPlanSummary {
  id: string;
  title: string;
  reviewStatus: string | null;
  planVersion: number | null;
  implementationStartedAt: string;
  updatedAt: string;
}

export interface ApprovedPlanAuthor {
  name: string;
  image: string | null;
}

export interface ApprovedPlanDetail extends ApprovedPlanSummary {
  content: string;
  author: ApprovedPlanAuthor;
}

export interface SharedPlanSnapshotInput {
  contentHash: string;
  diagramsHash: string;
  repositoriesHash: string;
  title: string;
  source: string;
  reviewStatus: SharedPlanReviewStatus;
  localRevisionNumber: number;
}

export function buildSharedPlanSnapshotInput(
  input: SharedPlanSnapshotInput,
): string {
  return JSON.stringify({
    contentHash: input.contentHash,
    diagramsHash: input.diagramsHash,
    repositoriesHash: input.repositoriesHash,
    title: input.title,
    source: input.source,
    reviewStatus: input.reviewStatus,
    localRevisionNumber: input.localRevisionNumber,
  });
}
