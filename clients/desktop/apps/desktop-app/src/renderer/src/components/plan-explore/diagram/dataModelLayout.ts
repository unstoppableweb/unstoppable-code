import dagre from 'dagre';
import { Position, type Edge, type Node } from '@xyflow/react';
import type {
  DataModelCardinality,
  DataModelChange,
  DataModelChangeType,
  DataModelEntity,
  DataModelField,
  DataModelGraph,
  DataModelRelationship,
} from '@canopy/desktop-shared/types/plan-diagrams';

export const DATA_MODEL_ENTITY_WIDTH = 280;
export const DATA_MODEL_ENTITY_BASE_HEIGHT = 72;
export const DATA_MODEL_FIELD_ROW_HEIGHT = 20;
export const DATA_MODEL_ENTITY_MIN_HEIGHT = 96;
export const DATA_MODEL_ENTITY_MAX_LAYOUT_HEIGHT = 220;

const RANK_SEP = 64;
const NODE_SEP = 40;

export function dataModelEntityHeightForFieldCount(count: number): number {
  const raw =
    DATA_MODEL_ENTITY_BASE_HEIGHT + count * DATA_MODEL_FIELD_ROW_HEIGHT;
  return Math.max(
    DATA_MODEL_ENTITY_MIN_HEIGHT,
    Math.min(DATA_MODEL_ENTITY_MAX_LAYOUT_HEIGHT, raw),
  );
}

export function dataModelEntityLayoutHeight(entity: DataModelEntity): number {
  return dataModelEntityHeightForFieldCount(entity.fields.length);
}

export interface DataModelEntityNodeData extends Record<string, unknown> {
  name: string;
  kind?: string;
  detail?: string;
  fields: DataModelField[];
  files?: string[];
  planNodeIds?: string[];
  changeType?: DataModelChangeType;
  changeNote?: string;
  fieldChanges?: Record<string, DataModelChangeType>;
  searchState?: 'match' | 'active';
}

export type DataModelFlowNode = Node<
  DataModelEntityNodeData,
  'dataModelEntity'
>;
export type DataModelFlowEdge = Edge;

export interface DataModelFlowLayoutResult {
  nodes: DataModelFlowNode[];
  edges: DataModelFlowEdge[];
}

export interface DataModelChangeMaps {
  entityChangeById: Map<string, DataModelChangeType>;
  entityNoteById: Map<string, string>;
  fieldChangeByEntity: Map<string, Map<string, DataModelChangeType>>;
  relationshipChangeById: Map<string, DataModelChangeType>;
}

type DataModelChangeInput =
  | DataModelChange
  | {
      id: string;
      target: 'field';
      type: DataModelChangeType;
      fieldId: string;
      note?: string;
    };

const RELATIONSHIP_EDGE_COLORS: Record<DataModelChangeType, string> = {
  added: 'var(--fg-success)',
  removed: 'var(--fg-destructive)',
  changed: 'var(--fg-warning)',
};

const CARDINALITY_LABELS: Record<DataModelCardinality, string> = {
  'one-to-one': '1:1',
  'one-to-many': '1:N',
  'many-to-one': 'N:1',
  'many-to-many': 'N:N',
  unknown: '',
};

function relationshipEdgeLabel(
  relationship: DataModelRelationship,
): string | undefined {
  if (relationship.label && relationship.label.trim().length > 0) {
    const cardinality = relationship.cardinality
      ? CARDINALITY_LABELS[relationship.cardinality]
      : '';
    return cardinality
      ? `${relationship.label} (${cardinality})`
      : relationship.label;
  }
  if (relationship.cardinality) {
    const cardinality = CARDINALITY_LABELS[relationship.cardinality];
    return cardinality.length > 0 ? cardinality : undefined;
  }
  return undefined;
}

function toEntityNodeData(
  entity: DataModelEntity,
  changeMaps: DataModelChangeMaps | undefined,
): DataModelEntityNodeData {
  const fieldChangeMap = changeMaps?.fieldChangeByEntity.get(entity.id);
  return {
    name: entity.name,
    kind: entity.kind,
    detail: entity.detail,
    fields: entity.fields,
    files: entity.files,
    planNodeIds: entity.planNodeIds,
    changeType: changeMaps?.entityChangeById.get(entity.id),
    changeNote: changeMaps?.entityNoteById.get(entity.id),
    fieldChanges:
      fieldChangeMap && fieldChangeMap.size > 0
        ? Object.fromEntries(fieldChangeMap)
        : undefined,
  };
}

export function computeDataModelLayout(
  graph: DataModelGraph | null | undefined,
  changeMaps?: DataModelChangeMaps,
): DataModelFlowLayoutResult {
  if (!graph || graph.entities.length === 0) {
    return { nodes: [], edges: [] };
  }

  const known = new Set(graph.entities.map((entity) => entity.id));

  const dagreGraph = new dagre.graphlib.Graph();
  dagreGraph.setGraph({
    rankdir: 'TB',
    nodesep: NODE_SEP,
    ranksep: RANK_SEP,
    marginx: 16,
    marginy: 16,
  });
  dagreGraph.setDefaultEdgeLabel(() => ({}));

  const heightById = new Map<string, number>();
  for (const entity of graph.entities) {
    const height = dataModelEntityLayoutHeight(entity);
    heightById.set(entity.id, height);
    dagreGraph.setNode(entity.id, {
      width: DATA_MODEL_ENTITY_WIDTH,
      height,
    });
  }

  const validRelationships = graph.relationships.filter(
    (relationship) =>
      known.has(relationship.from) && known.has(relationship.to),
  );
  for (const relationship of validRelationships) {
    dagreGraph.setEdge(relationship.from, relationship.to);
  }

  dagre.layout(dagreGraph);

  const nodes: DataModelFlowNode[] = graph.entities.map((entity) => {
    const positioned = dagreGraph.node(entity.id);
    const height = heightById.get(entity.id) ?? DATA_MODEL_ENTITY_MIN_HEIGHT;
    const x =
      positioned === undefined ? 0 : positioned.x - DATA_MODEL_ENTITY_WIDTH / 2;
    const y = positioned === undefined ? 0 : positioned.y - height / 2;
    return {
      id: entity.id,
      type: 'dataModelEntity',
      position: { x, y },
      data: toEntityNodeData(entity, changeMaps),
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      draggable: false,
      connectable: false,
    };
  });

  const edges: DataModelFlowEdge[] = validRelationships.map((relationship) => {
    const changeType = changeMaps?.relationshipChangeById.get(relationship.id);
    const stroke = changeType
      ? RELATIONSHIP_EDGE_COLORS[changeType]
      : undefined;
    return {
      id: relationship.id,
      source: relationship.from,
      target: relationship.to,
      type: 'smoothstep',
      label: relationshipEdgeLabel(relationship),
      ...(stroke
        ? {
            style: { stroke, strokeWidth: 2 },
            labelStyle: { fill: stroke },
          }
        : {}),
    };
  });

  return { nodes, edges };
}

export function buildUnifiedDataModelGraph(
  current: DataModelGraph,
  planned: DataModelGraph,
): DataModelGraph {
  const entityById = new Map<string, DataModelEntity>();
  for (const entity of current.entities) {
    entityById.set(entity.id, entity);
  }
  for (const entity of planned.entities) {
    const existing = entityById.get(entity.id);
    if (!existing) {
      entityById.set(entity.id, entity);
      continue;
    }
    const fieldById = new Map<string, DataModelField>();
    for (const field of entity.fields) {
      fieldById.set(field.id, field);
    }
    for (const field of existing.fields) {
      if (!fieldById.has(field.id)) {
        fieldById.set(field.id, field);
      }
    }
    entityById.set(entity.id, {
      ...entity,
      fields: Array.from(fieldById.values()),
    });
  }

  const relationshipById = new Map<string, DataModelRelationship>();
  for (const relationship of current.relationships) {
    relationshipById.set(relationship.id, relationship);
  }
  for (const relationship of planned.relationships) {
    relationshipById.set(relationship.id, relationship);
  }

  return {
    entities: Array.from(entityById.values()),
    relationships: Array.from(relationshipById.values()),
  };
}

export function buildDataModelChangeMaps(
  current: DataModelGraph,
  planned: DataModelGraph,
  changes: DataModelChangeInput[],
): DataModelChangeMaps {
  const entityChangeById = new Map<string, DataModelChangeType>();
  const entityNoteById = new Map<string, string>();
  const fieldChangeByEntity = new Map<
    string,
    Map<string, DataModelChangeType>
  >();
  const relationshipChangeById = new Map<string, DataModelChangeType>();

  const setFieldChange = (
    entityId: string,
    fieldId: string,
    type: DataModelChangeType,
  ): void => {
    let entityFields = fieldChangeByEntity.get(entityId);
    if (!entityFields) {
      entityFields = new Map<string, DataModelChangeType>();
      fieldChangeByEntity.set(entityId, entityFields);
    }
    entityFields.set(fieldId, type);
  };

  const plannedEntityById = new Map(
    planned.entities.map((entity) => [entity.id, entity] as const),
  );
  for (const entity of current.entities) {
    const plannedEntity = plannedEntityById.get(entity.id);
    if (!plannedEntity) {
      entityChangeById.set(entity.id, 'removed');
      continue;
    }
    const plannedFieldIds = new Set(
      plannedEntity.fields.map((field) => field.id),
    );
    for (const field of entity.fields) {
      if (!plannedFieldIds.has(field.id)) {
        setFieldChange(entity.id, field.id, 'removed');
      }
    }
  }

  const plannedRelationshipIds = new Set(
    planned.relationships.map((relationship) => relationship.id),
  );
  for (const relationship of current.relationships) {
    if (!plannedRelationshipIds.has(relationship.id)) {
      relationshipChangeById.set(relationship.id, 'removed');
    }
  }

  for (const change of changes) {
    if (change.target === 'entity') {
      entityChangeById.set(change.entityId, change.type);
      if (change.note !== undefined) {
        entityNoteById.set(change.entityId, change.note);
      }
    } else if (change.target === 'field') {
      if (!('entityId' in change) || change.entityId.length === 0) {
        continue;
      }
      setFieldChange(change.entityId, change.fieldId, change.type);
    } else if (change.target === 'relationship') {
      relationshipChangeById.set(change.relationshipId, change.type);
    }
  }

  return {
    entityChangeById,
    entityNoteById,
    fieldChangeByEntity,
    relationshipChangeById,
  };
}
