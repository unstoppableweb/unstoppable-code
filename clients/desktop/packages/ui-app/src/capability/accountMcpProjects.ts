import { WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import { stableStringify } from '@canopy/protocol/plans';
import {
  decideScopeAccountFill,
  McpScopeFillSchema,
  type McpScopeClaim,
} from '@canopy/protocol/canopy-core';
import {
  hasMcpServerRef,
  withMcpServerAccount,
  withoutMcpServerRef,
  type McpServerSelectionRef,
} from './accountMcpRows';

export interface McpAccountProjectDefaults {
  readonly mcpServerRefs?: readonly McpServerSelectionRef[];
}

export interface McpAccountProjectInput<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly id: string;
  readonly name: string;
  readonly defaults: D | null;
  readonly revision: number | null;
  readonly storedFill: unknown;
  readonly sharedChat: boolean;
  readonly otherChoice?: boolean;
}

export interface McpAccountProjectsTarget {
  readonly ref: McpServerSelectionRef;
  readonly connectionId: string | null;
  readonly otherAccountConfigIds: readonly string[];
}

export interface McpAccountProjectsScope {
  readonly scopeKey: string;
  readonly claim: McpScopeClaim | null;
  readonly claimUsable?: boolean;
  readonly liveConnectionIds: ReadonlySet<string>;
}

export type McpAccountProjectLabel =
  | 'all-projects'
  | 'other-account'
  | 'shared-chat'
  | 'unavailable'
  | null;

export interface McpAccountProjectRow {
  readonly id: string;
  readonly name: string;
  readonly uses: boolean;
  readonly otherAccount: boolean;
  readonly wouldFill: boolean;
  readonly pendingFill: boolean;
  readonly sharedChat: boolean;
  readonly label: McpAccountProjectLabel;
  readonly writable: boolean;
}

function claimOf(
  target: McpAccountProjectsTarget,
  scope: McpAccountProjectsScope,
  claimId: string,
): McpScopeClaim | null {
  return target.connectionId === null
    ? null
    : {
        claimId,
        scopeKey: scope.scopeKey,
        serverKey: target.ref.serverId,
        connectionId: target.connectionId,
        configId: target.ref.configId,
      };
}

export function mcpAccountHoldsScope(
  target: McpAccountProjectsTarget,
  scope: McpAccountProjectsScope | null,
): boolean {
  return (
    scope?.claim != null &&
    target.connectionId !== null &&
    scope.claim.connectionId === target.connectionId
  );
}

export function mcpAccountProjectRow(
  project: McpAccountProjectInput,
  target: McpAccountProjectsTarget,
  scope: McpAccountProjectsScope | null,
  newClaimId: string,
): McpAccountProjectRow {
  const { ref } = target;
  const refs = project.defaults?.mcpServerRefs ?? [];
  const uses = hasMcpServerRef(project.defaults, ref);
  const otherAccount =
    !uses &&
    refs.some(
      (candidate) =>
        candidate.serverId === ref.serverId &&
        candidate.configId !== ref.configId,
    );
  const decide = (claim: McpScopeClaim | null): string =>
    claim === null ||
    scope === null ||
    project.sharedChat ||
    !scope.liveConnectionIds.has(claim.connectionId)
      ? 'none'
      : decideScopeAccountFill(
          {
            refs: project.defaults?.mcpServerRefs ?? null,
            storedFill: project.storedFill,
            hasOtherChoice: project.otherChoice === true,
          },
          claim,
          scope.liveConnectionIds,
        ).kind;
  const held = mcpAccountHoldsScope(target, scope);
  const current = held ? (scope?.claim ?? null) : null;
  const pendingFill =
    scope?.claimUsable !== false && decide(current) === 'fill';
  const wouldFill = held
    ? pendingFill
    : scope === null
      ? false
      : decide(claimOf(target, scope, newClaimId)) === 'fill';
  const stored = McpScopeFillSchema.safeParse(project.storedFill);
  const filledHere =
    uses &&
    current !== null &&
    stored.success &&
    stored.data.claimId === current.claimId &&
    stored.data.filled?.connectionId === current.connectionId;
  return {
    id: project.id,
    name: project.name,
    uses,
    otherAccount,
    wouldFill,
    pendingFill,
    sharedChat: project.sharedChat,
    label:
      project.defaults === null || project.revision === null
        ? 'unavailable'
        : filledHere || pendingFill
          ? 'all-projects'
          : otherAccount
            ? 'other-account'
            : project.sharedChat && !uses
              ? 'shared-chat'
              : null,
    writable: project.defaults !== null && project.revision !== null,
  };
}

export interface McpAccountProjectsDraft<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly scope: McpAccountProjectsScope | null;
  readonly projects: readonly McpAccountProjectInput<D>[];
  readonly newClaimId: string;
  readonly allProjects: boolean;
  readonly checked: Readonly<Record<string, boolean>>;
}

export function mcpAccountProjectsDraft<D extends McpAccountProjectDefaults>(
  target: McpAccountProjectsTarget,
  scope: McpAccountProjectsScope | null,
  projects: readonly McpAccountProjectInput<D>[],
  newClaimId: string,
): McpAccountProjectsDraft<D> {
  return {
    scope,
    projects,
    newClaimId,
    allProjects: mcpAccountHoldsScope(target, scope),
    checked: {},
  };
}

export function rebaseMcpAccountProjectsDraft<
  D extends McpAccountProjectDefaults,
>(
  draft: McpAccountProjectsDraft<D>,
  scope: McpAccountProjectsScope | null,
  projects: readonly McpAccountProjectInput<D>[],
  freshClaimId: string,
): McpAccountProjectsDraft<D> {
  const seen = draft.scope?.claim?.claimId ?? null;
  const now = scope?.claim?.claimId ?? null;
  const newClaimId =
    now === seen && now !== draft.newClaimId ? draft.newClaimId : freshClaimId;
  return { ...draft, scope, projects, newClaimId };
}

function connectorRefs(
  project: McpAccountProjectInput,
  serverKey: string,
): string | null {
  return project.defaults === null
    ? null
    : stableStringify(
        (project.defaults.mcpServerRefs ?? []).filter(
          (ref) => ref.serverId === serverKey,
        ),
      );
}

function changedOnlyByFill(
  staged: McpAccountProjectInput,
  fresh: McpAccountProjectInput,
  serverKey: string,
  scope: McpAccountProjectsScope,
  held: boolean,
): boolean {
  if (
    staged.sharedChat !== fresh.sharedChat ||
    (staged.otherChoice === true) !== (fresh.otherChoice === true)
  )
    return false;
  const after = connectorRefs(fresh, serverKey);
  if (connectorRefs(staged, serverKey) === after) return true;
  if (
    !held ||
    scope.claim === null ||
    scope.claimUsable === false ||
    staged.sharedChat ||
    staged.defaults === null
  )
    return false;
  const decision = decideScopeAccountFill(
    {
      refs: staged.defaults.mcpServerRefs ?? [],
      storedFill: staged.storedFill,
      hasOtherChoice: staged.otherChoice === true,
    },
    scope.claim,
    scope.liveConnectionIds,
  );
  return (
    decision.kind === 'fill' &&
    after ===
      stableStringify(
        decision.refs.filter((ref) => ref.serverId === serverKey),
      ) &&
    stableStringify(fresh.storedFill) === stableStringify(decision.fill)
  );
}

export function mcpAccountProjectsDraftForSave<
  D extends McpAccountProjectDefaults,
>(
  draft: McpAccountProjectsDraft<D>,
  fresh: McpAccountProjectsDraft<D>,
  target: McpAccountProjectsTarget,
): McpAccountProjectsDraft<D> {
  const before = draft.scope;
  const after = fresh.scope;
  if (
    before === null ||
    after === null ||
    before.scopeKey !== after.scopeKey ||
    (before.claim?.claimId ?? null) !== (after.claim?.claimId ?? null) ||
    (before.claimUsable === false) !== (after.claimUsable === false)
  )
    return draft;
  const held = mcpAccountHoldsScope(target, after);
  const freshById = new Map(
    fresh.projects.map((project) => [project.id, project]),
  );
  const fillsOnly = draft.projects.every((project) => {
    const next = freshById.get(project.id);
    return (
      next === undefined ||
      changedOnlyByFill(project, next, target.ref.serverId, after, held)
    );
  });
  return fillsOnly
    ? rebaseMcpAccountProjectsDraft(
        draft,
        after,
        fresh.projects,
        fresh.newClaimId,
      )
    : draft;
}

export function mcpAccountProjectsDraftRows(
  draft: McpAccountProjectsDraft,
  target: McpAccountProjectsTarget,
): McpAccountProjectRow[] {
  return draft.projects.map((project) =>
    mcpAccountProjectRow(project, target, draft.scope, draft.newClaimId),
  );
}

function defaultChecked(
  row: McpAccountProjectRow,
  allProjects: boolean,
): boolean {
  return row.uses || (allProjects && row.wouldFill);
}

export function mcpAccountProjectChecked(
  row: McpAccountProjectRow,
  draft: Pick<McpAccountProjectsDraft, 'allProjects' | 'checked'>,
): boolean {
  return draft.checked[row.id] ?? defaultChecked(row, draft.allProjects);
}

export type McpAccountProjectEffect<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> =
  | { readonly kind: 'release'; readonly claimId: string }
  | {
      readonly kind: 'write';
      readonly projectId: string;
      readonly on: boolean;
      readonly defaults: D;
      readonly revision: number;
    }
  | {
      readonly kind: 'claim';
      readonly scopeKey: string;
      readonly connectionId: string;
      readonly claimId: string;
      readonly expectedClaimId: string | null;
      readonly excludedProjectIds: readonly string[];
      readonly excludedFills: Readonly<Record<string, unknown>>;
    };

export function planMcpAccountProjectsSave<D extends McpAccountProjectDefaults>(
  draft: McpAccountProjectsDraft<D>,
  target: McpAccountProjectsTarget,
): McpAccountProjectEffect<D>[] {
  const { ref, otherAccountConfigIds, connectionId } = target;
  const { scope } = draft;
  const held = mcpAccountHoldsScope(target, scope);
  const effects: McpAccountProjectEffect<D>[] = [];
  if (held && !draft.allProjects && scope?.claim)
    effects.push({ kind: 'release', claimId: scope.claim.claimId });
  const excluded: string[] = [];
  const excludedFills: Record<string, unknown> = {};
  const rows = mcpAccountProjectsDraftRows(draft, target);
  for (const [index, row] of rows.entries()) {
    const project = draft.projects[index];
    if (!project) continue;
    const checked = mcpAccountProjectChecked(row, draft);
    const filledByClaim = draft.allProjects && row.wouldFill;
    if (
      project.defaults !== null &&
      project.revision !== null &&
      checked !== row.uses &&
      !(checked && filledByClaim)
    )
      effects.push({
        kind: 'write',
        projectId: row.id,
        on: checked,
        defaults: checked
          ? withMcpServerAccount(project.defaults, ref, otherAccountConfigIds)
          : withoutMcpServerRef(project.defaults, ref),
        revision: project.revision,
      });
    const reached = held
      ? row.pendingFill
      : row.wouldFill || (row.uses && !row.sharedChat);
    if (draft.allProjects && !checked && reached) {
      excluded.push(row.id);
      excludedFills[row.id] = project.storedFill;
    }
  }
  const claims =
    draft.allProjects &&
    scope !== null &&
    connectionId !== null &&
    (!held || excluded.length > 0);
  if (claims)
    effects.push({
      kind: 'claim',
      scopeKey: scope.scopeKey,
      connectionId,
      claimId: draft.newClaimId,
      expectedClaimId: scope.claim?.claimId ?? null,
      excludedProjectIds: excluded,
      excludedFills,
    });
  return effects;
}

export function mcpAccountProjectsChangeCount(
  draft: McpAccountProjectsDraft,
  target: McpAccountProjectsTarget,
): number {
  const policy =
    draft.allProjects !== mcpAccountHoldsScope(target, draft.scope) ? 1 : 0;
  const rows = mcpAccountProjectsDraftRows(draft, target).filter(
    (row) =>
      row.writable &&
      draft.checked[row.id] !== undefined &&
      draft.checked[row.id] !== defaultChecked(row, draft.allProjects),
  ).length;
  return policy + rows;
}

export interface McpAccountProjectsStaged<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly scopeKey: string | null;
  readonly draft: McpAccountProjectsDraft<D>;
  readonly rebase: boolean;
}

export function mcpAccountProjectsCurrentDraft<
  D extends McpAccountProjectDefaults,
>(
  staged: McpAccountProjectsStaged<D> | null,
  live: McpAccountProjectsDraft<D>,
): McpAccountProjectsDraft<D> {
  if (staged === null || staged.scopeKey !== (live.scope?.scopeKey ?? null))
    return live;
  return staged.rebase
    ? rebaseMcpAccountProjectsDraft(
        staged.draft,
        live.scope,
        live.projects,
        live.newClaimId,
      )
    : staged.draft;
}

export interface McpAccountProjectsEffects<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly writeDefaults: (
    projectId: string,
    defaults: D,
    revision: number,
  ) => Promise<void>;
  readonly claim: (
    effect: Extract<McpAccountProjectEffect, { kind: 'claim' }>,
  ) => Promise<void>;
  readonly release: (claimId: string) => Promise<void>;
}

export async function runMcpAccountProjectsSave<
  D extends McpAccountProjectDefaults,
>(
  effects: readonly McpAccountProjectEffect<D>[],
  writer: McpAccountProjectsEffects<D>,
): Promise<void> {
  for (const effect of effects) {
    if (effect.kind === 'release') await writer.release(effect.claimId);
    else if (effect.kind === 'claim') await writer.claim(effect);
    else
      await writer.writeDefaults(
        effect.projectId,
        effect.defaults,
        effect.revision,
      );
  }
}

export interface McpAccountProjectsScopeRead {
  readonly scopeKey: string;
  readonly claim: (McpScopeClaim & { readonly usable?: boolean }) | null;
  readonly liveConnectionIds: readonly string[];
  readonly projects: readonly {
    readonly projectId: string;
    readonly storedFill: unknown;
    readonly sharedChat: boolean;
    readonly otherChoice?: boolean;
  }[];
}

export function mcpAccountProjectsInScope<D extends McpAccountProjectDefaults>(
  inputs: readonly McpAccountProjectInput<D>[],
  read: McpAccountProjectsScopeRead | null,
): {
  readonly projects: readonly McpAccountProjectInput<D>[];
  readonly scope: McpAccountProjectsScope | null;
} {
  if (read === null) return { projects: inputs, scope: null };
  const records = new Map(
    read.projects.map((project) => [project.projectId, project]),
  );
  return {
    projects: inputs.flatMap((input) => {
      const record = records.get(input.id);
      return record === undefined
        ? []
        : [
            {
              ...input,
              storedFill: record.storedFill,
              sharedChat: record.sharedChat,
              otherChoice: record.otherChoice === true,
            },
          ];
    }),
    scope: {
      scopeKey: read.scopeKey,
      claim: read.claim,
      claimUsable: read.claim?.usable !== false,
      liveConnectionIds: new Set(read.liveConnectionIds),
    },
  };
}

export function mcpAccountProjectsScopeLabel(
  scopeKey: string,
  organizations: readonly { readonly id: string; readonly name: string }[],
): string {
  if (!scopeKey.startsWith('org:')) return 'Personal';
  const organizationId = scopeKey.slice('org:'.length);
  const name = organizations
    .find((organization) => organization.id === organizationId)
    ?.name.trim();
  return name && name.length > 0 ? name : 'your organization';
}

export function mcpAccountScopeClaimRequest(
  effect: Extract<McpAccountProjectEffect, { kind: 'claim' }>,
  cloudExclusions: boolean,
): { readonly method: string; readonly params: Record<string, unknown> } {
  return {
    method: 'core.integration.mcpAccount.claimScope',
    params: {
      connectionId: effect.connectionId,
      scopeKey: effect.scopeKey,
      claimId: effect.claimId,
      expectedClaimId: effect.expectedClaimId,
      ...(cloudExclusions
        ? { excludedProjectIds: [...effect.excludedProjectIds] }
        : {}),
      _meta: { idempotencyKey: `mcp-scope-claim:${effect.claimId}` },
    },
  };
}

export function mcpAccountScopeReleaseRequest(
  serverKey: string,
  scopeKey: string,
  claimId: string,
): { readonly method: string; readonly params: Record<string, unknown> } {
  return {
    method: 'core.integration.mcpAccount.releaseScope',
    params: {
      serverKey,
      scopeKey,
      claimId,
      _meta: { idempotencyKey: `mcp-scope-release:${claimId}` },
    },
  };
}

export class McpAccountScopeRefusal extends Error {
  constructor(
    readonly kind: string,
    readonly code: string | undefined,
  ) {
    super(
      code === 'core.integration.mcpAccount.scopeChanged'
        ? `The account for all ${WORKSPACE_LABEL_PLURAL.toLowerCase()} changed. Check it and try again.`
        : `Couldn't change the account for all ${WORKSPACE_LABEL_PLURAL.toLowerCase()}. Try again.`,
    );
    this.name = 'McpAccountScopeRefusal';
  }

  get definite(): boolean {
    return [
      'conflict',
      'failed_precondition',
      'not_found',
      'permission_denied',
      'invalid_argument',
    ].includes(this.kind);
  }
}
