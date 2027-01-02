import dagre from 'dagre';
import { Position, type Edge, type Node } from '@xyflow/react';
import type {
  ParsedPlanGraph,
  PlanGraphNode,
  PlanGraphNodeKind,
} from '@canopy/desktop-shared/types/plan-diagrams';

export const PLAN_NODE_WIDTH = 220;
export const PLAN_NODE_HEIGHT = 72;

const COLUMN_GAP = 72;
const ROW_GAP = 40;
const PHASE_TO_TASKS_GAP = 56;

const RANK_SEP = 56;
const NODE_SEP = 36;

export interface PlanFlowNodeData extends Record<string, unknown> {
  kind: PlanGraphNodeKind;
  title: string;
  description: string;
  detail?: string;
  files?: string[];
  headingPath?: string[];
  quote?: string;
  parentId?: string;
  searchState?: 'match' | 'active';
}

export type PlanFlowNode = Node<PlanFlowNodeData, 'plan'>;
export type PlanFlowEdge = Edge;

export interface PlanGraphLayoutResult {
  nodes: PlanFlowNode[];
  edges: PlanFlowEdge[];
}

function toNodeData(node: PlanGraphNode): PlanFlowNodeData {
  return {
    kind: node.kind,
    title: node.title,
    description: node.description,
    detail: node.detail,
    files: node.files,
    headingPath: node.planAnchor.headingPath,
    quote: node.planAnchor.quote,
    parentId: node.parentId,
  };
}

function makeNode(node: PlanGraphNode, x: number, y: number): PlanFlowNode {
  return {
    id: node.id,
    type: 'plan',
    position: { x, y },
    data: toNodeData(node),
    sourcePosition: Position.Bottom,
    targetPosition: Position.Top,
    draggable: false,
    connectable: false,
  };
}

export function computePlanGraphLayout(
  graph: ParsedPlanGraph | null | undefined,
): PlanGraphLayoutResult {
  if (!graph || graph.nodes.length === 0) {
    return { nodes: [], edges: [] };
  }

  const phases = graph.nodes.filter((node) => node.kind === 'phase');
  if (phases.length === 0) {
    return dagreFallbackLayout(graph);
  }

  const phaseIds = new Set(phases.map((phase) => phase.id));
  const tasksByPhase = new Map<string, PlanGraphNode[]>();
  for (const phase of phases) {
    tasksByPhase.set(phase.id, []);
  }
  const orphanTasks: PlanGraphNode[] = [];
  for (const node of graph.nodes) {
    if (node.kind !== 'task') {
      continue;
    }
    const bucket =
      node.parentId && phaseIds.has(node.parentId)
        ? tasksByPhase.get(node.parentId)
        : undefined;
    if (bucket) {
      bucket.push(node);
    } else {
      orphanTasks.push(node);
    }
  }

  const columns: { phase: PlanGraphNode | null; tasks: PlanGraphNode[] }[] =
    phases.map((phase) => ({
      phase,
      tasks: tasksByPhase.get(phase.id) ?? [],
    }));
  if (orphanTasks.length > 0) {
    columns.push({ phase: null, tasks: orphanTasks });
  }

  const nodes: PlanFlowNode[] = [];
  const edges: PlanFlowEdge[] = [];
  const columnStep = PLAN_NODE_WIDTH + COLUMN_GAP;
  const rowStep = PLAN_NODE_HEIGHT + ROW_GAP;

  let previousPhaseId: string | null = null;
  columns.forEach((column, columnIndex) => {
    const x = columnIndex * columnStep;
    let tasksTop = 0;

    if (column.phase) {
      nodes.push(makeNode(column.phase, x, 0));
      tasksTop = PLAN_NODE_HEIGHT + PHASE_TO_TASKS_GAP;

      if (previousPhaseId) {
        edges.push({
          id: `phase-row:${previousPhaseId}->${column.phase.id}`,
          source: previousPhaseId,
          target: column.phase.id,
          sourceHandle: 'right',
          targetHandle: 'left',
          type: 'smoothstep',
        });
      }
      previousPhaseId = column.phase.id;
    }

    let previousInColumn: string | null = column.phase ? column.phase.id : null;
    column.tasks.forEach((task, taskIndex) => {
      const y = tasksTop + taskIndex * rowStep;
      nodes.push(makeNode(task, x, y));
      if (previousInColumn) {
        edges.push({
          id: `seq:${previousInColumn}->${task.id}`,
          source: previousInColumn,
          target: task.id,
          sourceHandle: 'bottom',
          targetHandle: 'top',
          type: 'smoothstep',
          animated: true,
        });
      }
      previousInColumn = task.id;
    });
  });

  return { nodes, edges };
}

function dagreFallbackLayout(graph: ParsedPlanGraph): PlanGraphLayoutResult {
  const known = new Set(graph.nodes.map((node) => node.id));

  const dagreGraph = new dagre.graphlib.Graph();
  dagreGraph.setGraph({
    rankdir: 'TB',
    nodesep: NODE_SEP,
    ranksep: RANK_SEP,
    marginx: 16,
    marginy: 16,
  });
  dagreGraph.setDefaultEdgeLabel(() => ({}));

  for (const node of graph.nodes) {
    dagreGraph.setNode(node.id, {
      width: PLAN_NODE_WIDTH,
      height: PLAN_NODE_HEIGHT,
    });
  }

  const validEdges = graph.edges.filter(
    (edge) => known.has(edge.from) && known.has(edge.to),
  );
  for (const edge of validEdges) {
    dagreGraph.setEdge(edge.from, edge.to);
  }

  dagre.layout(dagreGraph);

  const nodes: PlanFlowNode[] = graph.nodes.map((node) => {
    const positioned = dagreGraph.node(node.id);
    const x = positioned === undefined ? 0 : positioned.x - PLAN_NODE_WIDTH / 2;
    const y =
      positioned === undefined ? 0 : positioned.y - PLAN_NODE_HEIGHT / 2;
    return makeNode(node, x, y);
  });

  const edges: PlanFlowEdge[] = validEdges.map((edge, index) => ({
    id: `${edge.from}->${edge.to}-${index}`,
    source: edge.from,
    target: edge.to,
    sourceHandle: 'bottom',
    targetHandle: 'top',
    type: 'smoothstep',
    animated: edge.kind === 'sequence',
  }));

  return { nodes, edges };
}
