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

// ---------------------------------------------------------------------------
// The Projects editor's model (CAN-8553, CAN-7661 slice 5), shared by the
// desktop and the web. Pure: the host reads its projects and the person's
// "All projects" claim; this decides what each row shows and what a save
// writes, from the draft alone. What a row says "All projects" will do is
// what the fills do: both ask `decideScopeAccountFill`.
// ---------------------------------------------------------------------------

/** Default plugin selections as far as this editor reads and writes them. */
export interface McpAccountProjectDefaults {
  readonly mcpServerRefs?: readonly McpServerSelectionRef[];
}

/** One project of the selected scope, as the host read it. */
export interface McpAccountProjectInput<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly id: string;
  readonly name: string;
  /** The stored default plugins; null when they couldn't be read. */
  readonly defaults: D | null;
  /** The read's revision, sent with a write so a newer project is refused. */
  readonly revision: number | null;
  /** What the project recorded for the connector's claims, unparsed. */
  readonly storedFill: unknown;
  /** Holds a chat shared with someone: All projects leaves it out. */
  readonly sharedChat: boolean;
  /**
   * A choice the defaults don't show, as the fill counts it: a desktop
   * project turned off a global default of the connector.
   */
  readonly otherChoice?: boolean;
}

/** The account being placed, and the scope it may be used for. */
export interface McpAccountProjectsTarget {
  readonly ref: McpServerSelectionRef;
  /** Its account connection; null for a server with no account. */
  readonly connectionId: string | null;
  /** The configurations of the person's other accounts of the connector. */
  readonly otherAccountConfigIds: readonly string[];
}

/**
 * The scope's "All projects" state for the connector, when the host can
 * read and change it: signed in, with a cloud that lists claims.
 */
export interface McpAccountProjectsScope {
  readonly scopeKey: string;
  /** The scope's claim of the connector, whichever account it names. */
  readonly claim: McpScopeClaim | null;
  /** False when the claim's account is turned off or signed out: it fills nothing. */
  readonly claimUsable?: boolean;
  /** Every account of the person's that still exists. */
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
  /** The stored defaults pick this account. */
  readonly uses: boolean;
  /** They pick another of the person's accounts of the connector. */
  readonly otherAccount: boolean;
  /** "All projects" with this account would give it this account now. */
  readonly wouldFill: boolean;
  /** This account's claim hasn't reached it yet, and will give it the account. */
  readonly pendingFill: boolean;
  readonly sharedChat: boolean;
  readonly label: McpAccountProjectLabel;
  /** Its defaults can be written: read, with a revision. */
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

/** Whether the scope's claim is this account's. */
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

/**
 * One row of the editor. `newClaimId` is the id this account's claim would
 * take: what the row would do under it is what a fill would do.
 */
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
  // A claim whose account is gone or unusable reaches nothing, as the fills.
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

/**
 * What the person staged, with the read it was staged against. Everything a
 * save does is decided from this value, never from a newer read: a write
 * that no longer matches the stored project is refused by its revision.
 */
export interface McpAccountProjectsDraft<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly scope: McpAccountProjectsScope | null;
  readonly projects: readonly McpAccountProjectInput<D>[];
  /** The id a claim made from this draft takes, so a retry repeats it. */
  readonly newClaimId: string;
  readonly allProjects: boolean;
  /** Rows the person ticked or unticked, by project id. */
  readonly checked: Readonly<Record<string, boolean>>;
}

/** A fresh draft of a read: nothing staged. */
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

/**
 * The draft over a newer read, keeping what the person staged: after a save
 * refused part way, the rest is planned again from what is stored now. Its
 * claim keeps its id, so a retry replays it under the same key, until the
 * read shows that claim landed or another one: a claim then names the one it
 * replaces, so it takes `freshClaimId`.
 */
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

/** A project's refs of one connector, comparable; null when its defaults weren't read. */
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

/**
 * Whether a project's newer read differs, for this connector, only by what
 * the scope's claim of this account fills: its refs of the connector are the
 * same, or are what `decideScopeAccountFill` gives it (the fill runners ask
 * the same). Its stored fill may move otherwise: the person never wrote it,
 * and a save is checked against the stored one.
 */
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

/**
 * The draft a save plans from, given the read made just before it
 * (CAN-10136): what the person staged over that read when the only changes
 * since are fills of this account's claim, so a project filled meanwhile
 * saves at its new revision and stored fill. Anything else changed since
 * (the scope's claim, this connector on a project) keeps the staged read,
 * whose writes carry its revisions and claim as before.
 */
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

/** The draft's rows, from its own read. */
export function mcpAccountProjectsDraftRows(
  draft: McpAccountProjectsDraft,
  target: McpAccountProjectsTarget,
): McpAccountProjectRow[] {
  return draft.projects.map((project) =>
    mcpAccountProjectRow(project, target, draft.scope, draft.newClaimId),
  );
}

/** Whether a row shows ticked, with nothing staged for it. */
function defaultChecked(
  row: McpAccountProjectRow,
  allProjects: boolean,
): boolean {
  return row.uses || (allProjects && row.wouldFill);
}

/** Whether a row shows ticked in the draft. */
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
      /** Projects the claim would fill that the person left unticked. */
      readonly excludedProjectIds: readonly string[];
      /**
       * Each left-out project's stored fill as the draft read it: a host that
       * records them first refuses a project whose fill moved since.
       */
      readonly excludedFills: Readonly<Record<string, unknown>>;
    };

/**
 * The writes a save makes, in order: ending this account's claim, then each
 * row's own change, then a claim. A release goes first so no fill lands on
 * a row being unticked; rows go before a claim so the fill it starts finds
 * them as the person left them; the claim names every unticked project it
 * would otherwise fill. A row that can't be written plans nothing.
 */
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
    // Unticked, and the claim would give it this account: leave it out. A
    // new claim would also reach a row whose account this save removes.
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

/** How many changes Save would make, for its label. */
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

/** What the person staged, and the scope they staged it in. */
export interface McpAccountProjectsStaged<
  D extends McpAccountProjectDefaults = McpAccountProjectDefaults,
> {
  readonly scopeKey: string | null;
  readonly draft: McpAccountProjectsDraft<D>;
  /** A save was refused: the draft follows each read until edited again. */
  readonly rebase: boolean;
}

/**
 * The draft the editor shows: what the person staged in this scope, planned
 * against the read it was staged on, or after a refused save against each
 * new read; else a fresh draft of `live`. Another scope starts fresh.
 */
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

/** The host's writes, each refused by throwing. */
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

/**
 * Makes a save's writes in plan order and stops at the first refusal: what
 * landed stays, and the rest is planned again from the next read.
 */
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

/**
 * A host's read of "All projects" for one connector and scope (CAN-8553):
 * the scope's claim and its projects' records, for the signed-in account.
 */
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

/**
 * The editor's rows and scope from the host's projects and its scope read:
 * only the read's projects, each with its record. Without a read, every
 * project and no "All projects".
 */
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

/** `Personal`, or the organization's name. */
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

/** The web core claim a save makes, keyed by its claim id so a retry replays. */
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

/** The web core end of a claim, keyed by that claim's id. */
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

/** A web core refusal, kept for the editor's error and the host's next step. */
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

  /** Nothing was saved, and a retry with the same key won't save it either. */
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
