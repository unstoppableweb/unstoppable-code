import type {
  PlanCommentAuthorKind,
  PlanCommentRemoteAuthor,
  PlanCommentAnchor,
  PlanCommentThreadStatus,
  PlanCommentAnchorState,
} from '@canopy/protocol/plans';

export type {
  PlanAnchor,
  PlanGraphNodeKind,
  PlanGraphNode,
  PlanGraphEdgeKind,
  PlanGraphEdge,
  ParsedPlanGraph,
  LogicNode,
  LogicEdge,
  LogicFlow,
  LogicChangeType,
  LogicChange,
  LogicDiffDiagram,
  DataModelFieldKind,
  DataModelField,
  DataModelEntity,
  DataModelCardinality,
  DataModelRelationship,
  DataModelGraph,
  DataModelChangeTarget,
  DataModelChangeType,
  DataModelEntityChange,
  DataModelFieldChange,
  DataModelRelationshipChange,
  DataModelChange,
  DataModelDiffDiagram,
  DataModelDiffGenerationResult,
  PlanDiagramStatus,
  PlanDiagramArtifact,
  PlanDiagramArtifacts,
  PlanCommentAuthorKind,
  PlanCommentRemoteAuthor,
  PlanCommentAnchor,
  PlanCommentThreadStatus,
  PlanCommentAnchorState,
  WirePlanComment,
  WirePlanCommentThread,
} from '@canopy/protocol/plans';

export {
  PLAN_DIAGRAM_SCHEMA_VERSION,
  isPlanDiagramArtifacts,
  isParsedPlanGraph,
  isLogicDiffDiagram,
  isDataModelDiffDiagram,
  isDataModelDiffGenerationResult,
} from '@canopy/protocol/plans';

export type PlanCommentAuthor = PlanCommentAuthorKind;

export interface PlanComment {
  id: string;
  author: PlanCommentAuthorKind;
  remoteAuthor?: PlanCommentRemoteAuthor;
  body: string;
  createdAt: string;
  staged?: boolean;
  submittedToChat?: boolean;
}

export interface PlanCommentThread {
  id: string;
  status: PlanCommentThreadStatus;
  createdAt: string;
  anchor: PlanCommentAnchor;
  anchorState: PlanCommentAnchorState;
  comments: PlanComment[];
}

export {
  isPlanCommentThreadArray,
  isTrackedPlanData,
} from '@canopy/core-runtime/plans';
