export const SHARED_PLAN_FIXTURE_TIME = '2026-06-11T12:00:00.000Z';

export const SHARED_PLAN_TEAMMATES = Object.freeze({
  ada: Object.freeze({
    userId: '11111111-1111-4111-8111-111111111111',
    displayName: 'Ada Lovelace',
  }),
  grace: Object.freeze({
    userId: '22222222-2222-4222-8222-222222222222',
    displayName: 'Grace Hopper',
  }),
  unresolved: Object.freeze({
    userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    displayName: null,
  }),
});

const PLAN_SOURCES = new Set([
  'claude',
  'codex',
  'ollama',
  'pipeline',
  'imported',
  'detected',
]);
const REVIEW_STATUSES = new Set(['pending', 'approved', 'dismissed']);
const SYNC_STATUSES = new Set(['pending', 'syncing', 'synced', 'error']);
const SHARE_SCOPES = new Set(['private', 'team', 'organization']);
const DIAGRAM_STATUSES = new Set([
  'pending',
  'generating',
  'ready',
  'stale',
  'error',
]);
const COMMENT_AUTHORS = new Set(['user', 'agent', 'remote']);
const DIAGRAM_KINDS = ['sequence', 'logicDiff', 'dataModelDiff'];

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optional(value, type) {
  return value === undefined || typeof value === type;
}

function fail(planId, field, detail = '') {
  throw new Error(
    `Unseedable tracked plan ${String(planId)}: ${field}${detail ? ` (${detail})` : ''}`,
  );
}

function assertShareState(planId, share) {
  if (!isRecord(share)) fail(planId, 'share');
  if (typeof share.serverId !== 'string') fail(planId, 'share.serverId');
  if (typeof share.remoteId !== 'string') fail(planId, 'share.remoteId');
  if (!SHARE_SCOPES.has(share.shareScope)) fail(planId, 'share.shareScope');
  if (!optional(share.teamId, 'string')) fail(planId, 'share.teamId');
  if (!optional(share.organizationId, 'string')) {
    fail(planId, 'share.organizationId');
  }
  if (!SYNC_STATUSES.has(share.syncStatus)) fail(planId, 'share.syncStatus');
  for (const field of [
    'lastSyncedAt',
    'lastSyncedSnapshotHash',
    'lastSyncError',
  ]) {
    if (!optional(share[field], 'string')) fail(planId, `share.${field}`);
  }
  for (const field of [
    'lastSyncedLocalRevisionNumber',
    'lastSyncedRemoteRevisionNumber',
  ]) {
    if (!optional(share[field], 'number')) fail(planId, `share.${field}`);
  }
}

function assertDiagramData(planId, kind, data) {
  const field = `diagrams.${kind}.data`;
  if (!isRecord(data) || data.schemaVersion !== 1) fail(planId, field);
  if (kind === 'sequence') {
    if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
      fail(planId, field, 'nodes/edges');
    }
    const ids = new Set(data.nodes.map((node) => node.id));
    for (const node of data.nodes) {
      if (
        typeof node.id !== 'string' ||
        (node.kind !== 'phase' && node.kind !== 'task') ||
        typeof node.title !== 'string' ||
        typeof node.description !== 'string' ||
        !isRecord(node.planAnchor)
      ) {
        fail(planId, field, `node ${String(node.id)}`);
      }
    }
    for (const edge of data.edges) {
      if (!ids.has(edge.from) || !ids.has(edge.to)) {
        fail(planId, field, `edge ${edge.from}->${edge.to}`);
      }
    }
    return;
  }
  if (!isRecord(data.current) || !isRecord(data.planned)) {
    fail(planId, field, 'current/planned');
  }
  if (!Array.isArray(data.changes)) fail(planId, field, 'changes');
  if (kind === 'logicDiff') {
    for (const flow of [data.current, data.planned]) {
      if (!Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) {
        fail(planId, field, 'flow nodes/edges');
      }
    }
    return;
  }
  for (const graph of [data.current, data.planned]) {
    if (!Array.isArray(graph.entities) || !Array.isArray(graph.relationships)) {
      fail(planId, field, 'entities/relationships');
    }
    for (const entity of graph.entities) {
      if (
        typeof entity.id !== 'string' ||
        typeof entity.name !== 'string' ||
        !Array.isArray(entity.fields) ||
        !entity.fields.every(
          (entry) =>
            typeof entry.id === 'string' && typeof entry.name === 'string',
        )
      ) {
        fail(planId, field, `entity ${String(entity.id)}`);
      }
    }
  }
  for (const change of data.changes) {
    const valid =
      typeof change.id === 'string' &&
      ['added', 'removed', 'changed'].includes(change.type) &&
      ((change.target === 'entity' && typeof change.entityId === 'string') ||
        (change.target === 'field' &&
          typeof change.entityId === 'string' &&
          typeof change.fieldId === 'string') ||
        (change.target === 'relationship' &&
          typeof change.relationshipId === 'string'));
    if (!valid) fail(planId, field, `change ${String(change.id)}`);
  }
}

function assertDiagrams(planId, diagrams) {
  if (!isRecord(diagrams)) fail(planId, 'diagrams');
  for (const kind of DIAGRAM_KINDS) {
    const artifact = diagrams[kind];
    if (artifact === undefined) continue;
    if (
      !isRecord(artifact) ||
      typeof artifact.derivedFromRevision !== 'number' ||
      !DIAGRAM_STATUSES.has(artifact.status) ||
      !('data' in artifact)
    ) {
      fail(planId, `diagrams.${kind}`);
    }
    if (artifact.data !== null) assertDiagramData(planId, kind, artifact.data);
    if (artifact.status === 'ready' && artifact.data === null) {
      fail(planId, `diagrams.${kind}`, 'ready without data');
    }
  }
}

function assertComment(planId, threadId, comment) {
  const field = `commentThreads.${threadId}.comments.${String(comment?.id)}`;
  if (
    !isRecord(comment) ||
    typeof comment.id !== 'string' ||
    !COMMENT_AUTHORS.has(comment.author) ||
    typeof comment.body !== 'string' ||
    typeof comment.createdAt !== 'string' ||
    !optional(comment.staged, 'boolean') ||
    !optional(comment.submittedToChat, 'boolean')
  ) {
    fail(planId, field);
  }
  if (comment.author === 'remote') {
    const author = comment.remoteAuthor;
    if (
      !isRecord(author) ||
      typeof author.userId !== 'string' ||
      (author.displayName !== null && typeof author.displayName !== 'string')
    ) {
      fail(planId, `${field}.remoteAuthor`);
    }
  }
}

function assertThreads(planId, threads, content) {
  if (!Array.isArray(threads)) fail(planId, 'commentThreads');
  const ids = new Set();
  for (const thread of threads) {
    if (
      !isRecord(thread) ||
      typeof thread.id !== 'string' ||
      (thread.status !== 'open' && thread.status !== 'resolved') ||
      typeof thread.createdAt !== 'string' ||
      !isRecord(thread.anchor) ||
      typeof thread.anchor.quote !== 'string' ||
      (thread.anchorState !== 'matched' && thread.anchorState !== 'outdated') ||
      !Array.isArray(thread.comments)
    ) {
      fail(planId, `commentThreads.${String(thread?.id)}`);
    }
    if (ids.has(thread.id))
      fail(planId, `commentThreads.${thread.id}`, 'duplicate id');
    ids.add(thread.id);
    for (const comment of thread.comments) {
      assertComment(planId, thread.id, comment);
    }
    const expected =
      thread.anchor.unanchored === true || content.includes(thread.anchor.quote)
        ? 'matched'
        : 'outdated';
    if (thread.anchorState !== expected) {
      fail(
        planId,
        `commentThreads.${thread.id}.anchorState`,
        `the app computes ${expected} for this quote`,
      );
    }
  }
}

export function assertSeedableTrackedPlan(plan) {
  if (!isRecord(plan)) fail(plan, 'plan');
  const id = plan.id;
  for (const field of [
    'id',
    'projectId',
    'worktreeId',
    'title',
    'content',
    'createdAt',
    'updatedAt',
  ]) {
    if (typeof plan[field] !== 'string') fail(id, field);
  }
  if (!PLAN_SOURCES.has(plan.source)) fail(id, 'source');
  if (!REVIEW_STATUSES.has(plan.reviewStatus)) fail(id, 'reviewStatus');
  if (typeof plan.latestRevisionNumber !== 'number') {
    fail(id, 'latestRevisionNumber');
  }
  for (const field of [
    'approvedAt',
    'dismissedAt',
    'sourceFilePath',
    'sourceRepoId',
  ]) {
    if (!optional(plan[field], 'string')) fail(id, field);
  }
  if (!Array.isArray(plan.revisions) || plan.revisions.length === 0) {
    fail(id, 'revisions');
  }
  for (const revision of plan.revisions) {
    if (
      !isRecord(revision) ||
      typeof revision.revisionNumber !== 'number' ||
      typeof revision.content !== 'string' ||
      !PLAN_SOURCES.has(revision.source) ||
      !REVIEW_STATUSES.has(revision.reviewStatus) ||
      typeof revision.createdAt !== 'string' ||
      !optional(revision.approvedAt, 'string') ||
      !optional(revision.dismissedAt, 'string')
    ) {
      fail(id, `revisions.${String(revision?.revisionNumber)}`);
    }
  }
  const latest = plan.revisions.at(-1);
  if (
    latest.revisionNumber !== plan.latestRevisionNumber ||
    latest.content !== plan.content
  ) {
    fail(id, 'revisions', 'the last revision must match the plan content');
  }
  if (
    !Array.isArray(plan.linkedExecutionIds) ||
    !plan.linkedExecutionIds.every((entry) => typeof entry === 'string')
  ) {
    fail(id, 'linkedExecutionIds');
  }
  if (!optional(plan.hidden, 'boolean')) fail(id, 'hidden');
  if (
    plan.lastEditSource !== undefined &&
    plan.lastEditSource !== 'agent' &&
    plan.lastEditSource !== 'pipeline'
  ) {
    fail(id, 'lastEditSource');
  }
  if (plan.diagrams !== undefined) assertDiagrams(id, plan.diagrams);
  if (plan.commentThreads !== undefined) {
    assertThreads(id, plan.commentThreads, plan.content);
  }
  if (plan.share !== undefined) assertShareState(id, plan.share);
  return plan;
}

export function buildTrackedPlan({
  id,
  projectId,
  worktreeId,
  title,
  content,
  source = 'claude',
  reviewStatus = 'pending',
  latestRevisionNumber = 1,
  revisions,
  createdAt = SHARED_PLAN_FIXTURE_TIME,
  updatedAt = createdAt,
  hidden,
  diagrams,
  commentThreads,
  share,
  linkedExecutionIds = [],
}) {
  const history =
    revisions ??
    Array.from({ length: latestRevisionNumber }, (_, index) => {
      const revisionNumber = index + 1;
      return {
        revisionNumber,
        content:
          revisionNumber === latestRevisionNumber
            ? content
            : `# ${title}\n\nEarlier draft (revision ${revisionNumber}).`,
        source,
        reviewStatus,
        createdAt,
      };
    });
  const plan = {
    id,
    projectId,
    worktreeId,
    source,
    title,
    content,
    reviewStatus,
    createdAt,
    updatedAt,
    latestRevisionNumber,
    revisions: history,
    linkedExecutionIds,
    ...(hidden === undefined ? {} : { hidden }),
    ...(diagrams === undefined ? {} : { diagrams }),
    ...(commentThreads === undefined ? {} : { commentThreads }),
    ...(share === undefined ? {} : { share }),
  };
  return assertSeedableTrackedPlan(plan);
}

export function documentAnchor({
  quote,
  renderedText,
  lineStart,
  lineEnd,
  headingPath,
}) {
  return {
    quote,
    ...(renderedText === undefined ? {} : { renderedText }),
    ...(lineStart === undefined ? {} : { lineStart }),
    ...(lineEnd === undefined ? {} : { lineEnd }),
    ...(headingPath === undefined ? {} : { headingPath }),
  };
}

export function buildPlanCommentThread({
  id,
  status = 'open',
  createdAt = SHARED_PLAN_FIXTURE_TIME,
  anchor,
  anchorState = 'matched',
  comments,
}) {
  return { id, status, createdAt, anchor, anchorState, comments };
}

export function remoteComment({
  id,
  author,
  body,
  createdAt = SHARED_PLAN_FIXTURE_TIME,
  submittedToChat,
}) {
  return {
    id,
    author: 'remote',
    remoteAuthor: { userId: author.userId, displayName: author.displayName },
    body,
    createdAt,
    ...(submittedToChat === undefined ? {} : { submittedToChat }),
  };
}

export function userComment({
  id,
  body,
  createdAt = SHARED_PLAN_FIXTURE_TIME,
  staged,
}) {
  return {
    id,
    author: 'user',
    body,
    createdAt,
    ...(staged === undefined ? {} : { staged }),
  };
}

export function readyDiagramArtifacts({
  revision = 1,
  sequence,
  logicDiff,
  dataModelDiff,
  generatedAt = SHARED_PLAN_FIXTURE_TIME,
}) {
  const artifact = (data) => ({
    data,
    derivedFromRevision: revision,
    status: 'ready',
    generatedAt,
  });
  return {
    ...(sequence === undefined ? {} : { sequence: artifact(sequence) }),
    ...(logicDiff === undefined ? {} : { logicDiff: artifact(logicDiff) }),
    ...(dataModelDiff === undefined
      ? {}
      : { dataModelDiff: artifact(dataModelDiff) }),
  };
}

export function sequenceGraphFor(sections, { planTitle } = {}) {
  const nodes = [];
  const edges = [];
  sections.forEach((section, sectionIndex) => {
    const headingPath = planTitle
      ? [planTitle, section.title]
      : [section.title];
    nodes.push({
      id: section.id,
      kind: 'phase',
      title: section.title,
      description: `Phase ${sectionIndex + 1}`,
      planAnchor: { headingPath },
    });
    if (sectionIndex > 0) {
      edges.push({
        from: sections[sectionIndex - 1].id,
        to: section.id,
        kind: 'sequence',
      });
    }
    section.tasks.forEach((task, taskIndex) => {
      nodes.push({
        id: task.id,
        kind: 'task',
        title: task.title,
        description: task.description ?? task.title,
        parentId: section.id,
        planAnchor: {
          headingPath,
          ...(task.quote ? { quote: task.quote } : {}),
        },
        ...(task.files ? { files: task.files } : {}),
      });
      if (taskIndex > 0) {
        edges.push({
          from: section.tasks[taskIndex - 1].id,
          to: task.id,
          kind: 'depends-on',
        });
      }
    });
  });
  return { schemaVersion: 1, nodes, edges };
}

export function logicDiffFor(sections) {
  const currentNodes = sections.map((section) => ({
    id: `logic-${section.id}`,
    label: `${section.title} today`,
    planNodeIds: [section.id],
  }));
  const plannedNodes = [
    ...currentNodes,
    ...sections.map((section) => ({
      id: `logic-${section.id}-planned`,
      label: `${section.title} planned step`,
      detail: `Added by ${section.title}.`,
      planNodeIds: [section.id],
    })),
  ];
  const chain = (ids) =>
    ids.slice(1).map((id, index) => ({ from: ids[index], to: id }));
  return {
    schemaVersion: 1,
    current: {
      nodes: currentNodes,
      edges: chain(currentNodes.map((node) => node.id)),
    },
    planned: {
      nodes: plannedNodes,
      edges: [
        ...chain(currentNodes.map((node) => node.id)),
        ...sections.map((section) => ({
          from: `logic-${section.id}`,
          to: `logic-${section.id}-planned`,
          label: 'then',
        })),
      ],
    },
    changes: sections.map((section) => ({
      nodeId: `logic-${section.id}-planned`,
      type: 'added',
      note: `New step for ${section.title}.`,
    })),
  };
}

export function dataModelDiffFor(planNodeIds = []) {
  const plan = {
    id: 'plan',
    name: 'Plan',
    kind: 'table',
    fields: [
      { id: 'id', name: 'id', type: 'uuid', kind: 'primary' },
      { id: 'title', name: 'title', type: 'text', kind: 'regular' },
    ],
    planNodeIds,
  };
  const plannedPlan = {
    ...plan,
    fields: [
      ...plan.fields,
      { id: 'revision', name: 'revision', type: 'integer', kind: 'regular' },
    ],
  };
  const thread = {
    id: 'plan_comment_thread',
    name: 'PlanCommentThread',
    kind: 'table',
    fields: [
      { id: 'id', name: 'id', type: 'uuid', kind: 'primary' },
      { id: 'plan_id', name: 'plan_id', type: 'uuid', kind: 'foreign' },
      { id: 'status', name: 'status', type: 'text', kind: 'regular' },
    ],
    planNodeIds,
  };
  const comment = {
    id: 'plan_comment',
    name: 'PlanComment',
    kind: 'table',
    fields: [
      { id: 'id', name: 'id', type: 'uuid', kind: 'primary' },
      { id: 'thread_id', name: 'thread_id', type: 'uuid', kind: 'foreign' },
      { id: 'body', name: 'body', type: 'text', kind: 'regular' },
    ],
    planNodeIds,
  };
  return {
    schemaVersion: 1,
    current: { entities: [plan], relationships: [] },
    planned: {
      entities: [plannedPlan, thread, comment],
      relationships: [
        {
          id: 'plan-threads',
          from: 'plan',
          to: 'plan_comment_thread',
          label: 'has',
          cardinality: 'one-to-many',
        },
        {
          id: 'thread-comments',
          from: 'plan_comment_thread',
          to: 'plan_comment',
          label: 'has',
          cardinality: 'one-to-many',
        },
      ],
    },
    changes: [
      {
        id: 'change-plan-revision',
        target: 'field',
        type: 'added',
        entityId: 'plan',
        fieldId: 'revision',
      },
      {
        id: 'change-thread',
        target: 'entity',
        type: 'added',
        entityId: 'plan_comment_thread',
      },
      {
        id: 'change-comment',
        target: 'entity',
        type: 'added',
        entityId: 'plan_comment',
      },
      {
        id: 'change-plan-threads',
        target: 'relationship',
        type: 'added',
        relationshipId: 'plan-threads',
      },
      {
        id: 'change-thread-comments',
        target: 'relationship',
        type: 'added',
        relationshipId: 'thread-comments',
      },
    ],
  };
}

export const LARGE_PLAN_SENTINEL = 'Plan open sentinel: final review';

const FILLER_WORDS = [
  'coordinate',
  'renderer',
  'workspace',
  'deterministic',
  'fixture',
  'panel',
  'revision',
  'comment',
  'diagram',
  'anchor',
  'measure',
  'layout',
  'teammate',
  'shared',
  'history',
  'placement',
];

function fillerParagraph(seed, bytes) {
  const words = [];
  let length = 0;
  for (let index = 0; length < bytes; index += 1) {
    const word = FILLER_WORDS[(seed * 7 + index * 3) % FILLER_WORDS.length];
    words.push(word);
    length += word.length + 1;
  }
  const text = words.join(' ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

export function buildLargePlanFixture({
  id = 'plan-open-large',
  projectId,
  worktreeId,
  title = 'Plan workspace performance fixture',
  sections: sectionCount,
  tasksPerSection,
  paragraphBytes,
  diagramTasksPerSection,
  commentThreads: commentThreadCount,
  share,
  hidden,
}) {
  for (const [name, value] of Object.entries({
    sections: sectionCount,
    tasksPerSection,
    paragraphBytes,
    diagramTasksPerSection,
  })) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`buildLargePlanFixture requires a positive ${name}`);
    }
  }
  if (!Number.isInteger(commentThreadCount) || commentThreadCount < 0) {
    throw new Error('buildLargePlanFixture requires commentThreads >= 0');
  }

  const lines = [
    `# ${title}`,
    '',
    'Deterministic plan used to measure opening, reading, and diagram switching.',
    '',
  ];
  const sections = [];
  const taskQuotes = [];
  for (let s = 1; s <= sectionCount; s += 1) {
    const sectionTitle = `Phase ${s}: Workstream ${s}`;
    lines.push(
      `## ${sectionTitle}`,
      '',
      fillerParagraph(s, paragraphBytes),
      '',
    );
    const tasks = [];
    for (let t = 1; t <= tasksPerSection; t += 1) {
      const plain = `Task ${s}.${t}: Implement workstream ${s} step ${t}`;
      lines.push(
        `- ${plain} in \`src/workstream-${s}/step-${t}.ts\` and **verify** it.`,
      );
      taskQuotes.push({ quote: plain, heading: sectionTitle });
      if (t <= diagramTasksPerSection) {
        tasks.push({ id: `task-${s}-${t}`, title: plain, quote: plain });
      }
    }
    lines.push('');
    if (s % 5 === 0) {
      lines.push(
        '| Check | Owner | Status |',
        '| --- | --- | --- |',
        `| Workstream ${s} review | Platform | Pending |`,
        `| Workstream ${s} rollout | Platform | Planned |`,
        '',
      );
    }
    if (s % 4 === 0) {
      lines.push(
        '```ts',
        `export function workstream${s}(): number {`,
        `  return ${s};`,
        '}',
        '```',
        '',
      );
    }
    sections.push({ id: `phase-${s}`, title: sectionTitle, tasks });
  }
  lines.push(
    `## ${LARGE_PLAN_SENTINEL}`,
    '',
    'Confirm every workstream is complete before rollout.',
  );
  const content = lines.join('\n');

  const authors = [
    SHARED_PLAN_TEAMMATES.ada,
    SHARED_PLAN_TEAMMATES.grace,
    SHARED_PLAN_TEAMMATES.unresolved,
  ];
  const threads = [];
  for (let index = 0; index < commentThreadCount; index += 1) {
    const target = taskQuotes[(index * 5) % taskQuotes.length];
    const minute = String(index % 60).padStart(2, '0');
    const createdAt = `2026-06-11T13:${minute}:00.000Z`;
    const comments = [
      remoteComment({
        id: `${id}-comment-${index}-1`,
        author: authors[index % authors.length],
        body: `Question ${index + 1} about ${target.quote}.`,
        createdAt,
        ...(index % 4 === 3 ? { submittedToChat: true } : {}),
      }),
    ];
    if (index % 2 === 1) {
      comments.push(
        userComment({
          id: `${id}-comment-${index}-2`,
          body: `Answer ${index + 1}: keep the current approach.`,
          createdAt: `2026-06-11T14:${minute}:00.000Z`,
        }),
      );
    }
    threads.push(
      buildPlanCommentThread({
        id: `${id}-thread-${index}`,
        status: index % 3 === 2 ? 'resolved' : 'open',
        createdAt,
        anchor: documentAnchor({
          quote: target.quote,
          renderedText: target.quote,
          headingPath: [title, target.heading],
        }),
        comments,
      }),
    );
  }

  const sequence = sequenceGraphFor(sections, { planTitle: title });
  const logicDiff = logicDiffFor(sections);
  const plan = buildTrackedPlan({
    id,
    projectId,
    worktreeId,
    title,
    content,
    diagrams: readyDiagramArtifacts({
      revision: 1,
      sequence,
      logicDiff,
      dataModelDiff: dataModelDiffFor([sections[0].id]),
    }),
    commentThreads: threads,
    ...(share === undefined ? {} : { share }),
    ...(hidden === undefined ? {} : { hidden }),
  });
  const logicNodeIds = new Set([
    ...logicDiff.current.nodes.map((node) => node.id),
    ...logicDiff.planned.nodes.map((node) => node.id),
  ]);
  return {
    plan,
    sentinel: LARGE_PLAN_SENTINEL,
    logicNodeId: `logic-${sections.at(-1).id}-planned`,
    sequenceNodeId: sections.at(-1).id,
    contentBytes: byteLength(content),
    sequenceNodeCount: sequence.nodes.length,
    logicNodeCount: logicNodeIds.size,
    commentThreadCount: threads.length,
  };
}
