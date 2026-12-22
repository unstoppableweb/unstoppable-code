import { z } from 'zod';

import type { McpAccountSelectionRef } from '../../../mcp-servers/account-selection';

// ---------------------------------------------------------------------------
// The account a person chose for "All projects" of a connector (CAN-7661).
//
// A claim saves the choice for one scope: Personal, or one organization. Each
// project then takes the chosen account into its own defaults once per claim,
// and records that in a fill, so what the person does there afterwards wins.
//
// The operation that saves a claim is web only: `./mcp-scope-claims`.
// ---------------------------------------------------------------------------

/** Most projects one claim may leave out. */
export const MCP_SCOPE_CLAIM_EXCLUSIONS_MAX = 1000;

/** Lower case, as Postgres returns ids, so stored and sent ones compare. */
const UuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** A serialized workspace context (`serializeWorkspaceContext`). */
const ScopeKeySchema = z
  .string()
  .regex(
    /^(?:personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );

/**
 * What one project took from a claim, stored on the project by server key.
 * `claimId` is the last claim it answered, so each claim reaches it once.
 * `filled` is the account a fill put in its defaults; null when the project
 * kept its own choice or was left out.
 */
export const McpScopeFillSchema = z.strictObject({
  claimId: UuidSchema,
  scopeKey: ScopeKeySchema,
  filled: z
    .strictObject({ connectionId: UuidSchema, configId: z.string().min(1) })
    .nullable(),
});
export type McpScopeFill = z.output<typeof McpScopeFillSchema>;

/**
 * A desktop project's fills: by Canopy account, then by server key. The
 * person may use another Canopy account on the same computer.
 */
export type McpScopeFillsByAccount = Readonly<
  Record<string, Readonly<Record<string, McpScopeFill>>>
>;

/** Whether `ref` is the personal account a fill put in a project's defaults. */
export function isFilledMcpRef(
  { owner, serverId, configId }: McpAccountSelectionRef,
  serverKey: string,
  { filled }: McpScopeFill,
): boolean {
  return !owner && serverId === serverKey && configId === filled?.configId;
}

/**
 * `refs` less the accounts a fill put in the project: what an automation there
 * inherits (CAN-10104). `fills` holds the project's stored fills by server
 * key, one record per Canopy account on desktop. A fill is trusted as stored,
 * so a filled account whose connection is gone still stays out.
 */
export function withoutFilledMcpRefs<Ref extends McpAccountSelectionRef>(
  refs: readonly Ref[],
  fills: readonly unknown[],
): readonly Ref[] {
  const stored = fills.flatMap((byServer) => {
    const parsed = z.record(z.string(), z.unknown()).safeParse(byServer);
    if (!parsed.success) return [];
    return Object.entries(parsed.data).flatMap(([serverKey, value]) => {
      const fill = McpScopeFillSchema.safeParse(value);
      return fill.success ? [[serverKey, fill.data] as const] : [];
    });
  });
  if (stored.length === 0) return refs;
  const kept = refs.filter(
    (ref) =>
      !stored.some(([serverKey, fill]) => isFilledMcpRef(ref, serverKey, fill)),
  );
  return kept.length === refs.length ? refs : kept;
}

/**
 * A desktop project's default server refs and stored fills as its owner's
 * scope allows them (CAN-7661). A project can move between Personal and an
 * organization, so a fill of any other scope stops counting here, with the
 * account it put there; an account the person added stays. `scopeKey` is null
 * when the owner can't be read: no fill counts then.
 */
export function ownedMcpScopeFills<Ref extends McpAccountSelectionRef>(
  refs: readonly Ref[],
  stored: unknown,
  scopeKey: string | null,
): { readonly refs: readonly Ref[]; readonly fills?: McpScopeFillsByAccount } {
  const accounts = z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .safeParse(stored);
  if (!accounts.success) return { refs };
  let kept = refs;
  const fills = Object.entries(accounts.data).flatMap(
    ([accountId, byServer]) => {
      const own = Object.entries(byServer).flatMap(([serverKey, value]) => {
        const fill = McpScopeFillSchema.safeParse(value);
        if (!fill.success) return [];
        if (fill.data.scopeKey === scopeKey)
          return [[serverKey, fill.data] as const];
        kept = kept.filter((ref) => !isFilledMcpRef(ref, serverKey, fill.data));
        return [];
      });
      return own.length === 0
        ? []
        : [[accountId, Object.fromEntries(own)] as const];
    },
  );
  return {
    refs: kept,
    ...(fills.length === 0 ? {} : { fills: Object.fromEntries(fills) }),
  };
}

/**
 * A project's stored fills with one claim marked as answered without taking
 * its account. An account an earlier claim in this scope filled stays on
 * record, so removing that account still takes it out of the project.
 */
export function excludeFromMcpScopeClaim(
  stored: Readonly<Record<string, unknown>>,
  serverKey: string,
  claim: Pick<McpScopeFill, 'claimId' | 'scopeKey'>,
): Record<string, unknown> {
  const earlier = McpScopeFillSchema.safeParse(stored[serverKey]);
  const fill: McpScopeFill = {
    claimId: claim.claimId,
    scopeKey: claim.scopeKey,
    filled:
      earlier.success && earlier.data.scopeKey === claim.scopeKey
        ? earlier.data.filled
        : null,
  };
  return { ...stored, [serverKey]: fill };
}

/** A stored claim, with the account it names as a selection ref names it. */
export interface McpScopeClaim {
  readonly claimId: string;
  readonly scopeKey: string;
  readonly serverKey: string;
  readonly connectionId: string;
  readonly configId: string;
}

const McpScopeClaimSchema = z.object({
  claimId: UuidSchema,
  scopeKey: ScopeKeySchema,
  serverKey: z.string().min(1),
  connectionId: UuidSchema,
  configId: z.string().min(1),
});

/**
 * `scopeAccounts` on the account list (`GET /mcp-connections`): the person's
 * claims, each only for a scope they are a member of now and with its usable
 * account in the same list. `storedClaims` are those of a current scope
 * whatever their account's state, `usable` while it is turned on and
 * connected: what the Projects editor shows, so a new claim names the one it
 * replaces (CAN-8553); a server without them sends none. `accountId` is the
 * Canopy user's external id. A server without `scopeAccounts` predates "All
 * projects".
 */
export const McpScopeAccountsListSchema = z.object({
  accountId: z.string().min(1),
  claims: z.array(McpScopeClaimSchema),
  storedClaims: z
    .array(McpScopeClaimSchema.extend({ usable: z.boolean() }))
    .optional(),
});

/** What a project does with a claim: `fill` is saved in the same write. */
export type McpScopeFillDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'keep'; readonly fill: McpScopeFill }
  | {
      readonly kind: 'fill';
      readonly fill: McpScopeFill;
      /** The project's new server refs. */
      readonly refs: readonly McpAccountSelectionRef[];
    };

/**
 * What one project does with its scope's current claim (CAN-7661). It takes
 * each claim at most once, and what the person did there wins: an account a
 * fill added moves to the new one, anything else they chose or turned off
 * stays. The host has checked that the claim is the project's scope's.
 *
 * A stored fill is checked as it is read: one of another scope, or whose
 * account is gone, says nothing about this project any more, so nothing has
 * to clean it up.
 */
export function decideScopeAccountFill(
  project: {
    /** The default server refs; null when the stored defaults are unreadable. */
    readonly refs: readonly McpAccountSelectionRef[] | null;
    /** The project's stored fill for this server, unparsed. */
    readonly storedFill: unknown;
    /**
     * A choice the refs don't show: a desktop project turned off a global
     * default of this server, or its organization shares a connection of it.
     */
    readonly hasOtherChoice?: boolean;
  },
  claim: McpScopeClaim,
  /** The person's accounts of this server that still exist. */
  liveConnectionIds: ReadonlySet<string>,
): McpScopeFillDecision {
  const { claimId, scopeKey, serverKey, connectionId, configId } = claim;
  const parsed = McpScopeFillSchema.safeParse(project.storedFill);
  const stored =
    parsed.success && parsed.data.scopeKey === scopeKey ? parsed.data : null;
  if (stored?.claimId === claimId) return { kind: 'none' };
  const { refs } = project;
  // A legacy `account:<connectionId>` ref may be an account of this server.
  if (
    refs === null ||
    refs.some(
      (ref) => ref.owner === undefined && ref.serverId.startsWith('account:'),
    )
  )
    return { kind: 'none' };

  const keep = (filled: McpScopeFill['filled']): McpScopeFillDecision => ({
    kind: 'keep',
    fill: { claimId, scopeKey, filled },
  });
  const account = { serverId: serverKey, configId };
  const fill = (
    next: readonly McpAccountSelectionRef[],
  ): McpScopeFillDecision => ({
    kind: 'fill',
    fill: { claimId, scopeKey, filled: { connectionId, configId } },
    refs: next,
  });

  // An organization's connection of the server is a choice too.
  const selected = refs.filter((ref) => ref.serverId === serverKey);
  const earlier =
    stored === null ||
    (stored.filled !== null &&
      !liveConnectionIds.has(stored.filled.connectionId))
      ? null
      : stored;
  if (earlier === null)
    return selected.length === 0 && project.hasOtherChoice !== true
      ? fill([...refs, account])
      : keep(null);
  const filledRef = selected.find(
    (ref) =>
      ref.owner === undefined && ref.configId === earlier.filled?.configId,
  );
  // Turned off, or the person's own choice.
  if (filledRef === undefined) return keep(null);
  // Beside another choice the earlier account stays, and stays on record, so
  // removing it still takes it out.
  if (selected.length > 1) return keep(earlier.filled);
  return fill(refs.map((ref) => (ref === filledRef ? account : ref)));
}
