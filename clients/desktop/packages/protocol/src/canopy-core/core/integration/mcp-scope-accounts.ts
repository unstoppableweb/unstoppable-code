import { z } from 'zod';

import type { McpAccountSelectionRef } from '../../../mcp-servers/account-selection';

export const MCP_SCOPE_CLAIM_EXCLUSIONS_MAX = 1000;

const UuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

const ScopeKeySchema = z
  .string()
  .regex(
    /^(?:personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );

export const McpScopeFillSchema = z.strictObject({
  claimId: UuidSchema,
  scopeKey: ScopeKeySchema,
  filled: z
    .strictObject({ connectionId: UuidSchema, configId: z.string().min(1) })
    .nullable(),
});
export type McpScopeFill = z.output<typeof McpScopeFillSchema>;

export type McpScopeFillsByAccount = Readonly<
  Record<string, Readonly<Record<string, McpScopeFill>>>
>;

export function isFilledMcpRef(
  { owner, serverId, configId }: McpAccountSelectionRef,
  serverKey: string,
  { filled }: McpScopeFill,
): boolean {
  return !owner && serverId === serverKey && configId === filled?.configId;
}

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

export const McpScopeAccountsListSchema = z.object({
  accountId: z.string().min(1),
  claims: z.array(McpScopeClaimSchema),
  storedClaims: z
    .array(McpScopeClaimSchema.extend({ usable: z.boolean() }))
    .optional(),
});

export type McpScopeFillDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'keep'; readonly fill: McpScopeFill }
  | {
      readonly kind: 'fill';
      readonly fill: McpScopeFill;
      readonly refs: readonly McpAccountSelectionRef[];
    };

export function decideScopeAccountFill(
  project: {
    readonly refs: readonly McpAccountSelectionRef[] | null;
    readonly storedFill: unknown;
    readonly hasOtherChoice?: boolean;
  },
  claim: McpScopeClaim,
  liveConnectionIds: ReadonlySet<string>,
): McpScopeFillDecision {
  const { claimId, scopeKey, serverKey, connectionId, configId } = claim;
  const parsed = McpScopeFillSchema.safeParse(project.storedFill);
  const stored =
    parsed.success && parsed.data.scopeKey === scopeKey ? parsed.data : null;
  if (stored?.claimId === claimId) return { kind: 'none' };
  const { refs } = project;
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
  if (filledRef === undefined) return keep(null);
  if (selected.length > 1) return keep(earlier.filled);
  return fill(refs.map((ref) => (ref === filledRef ? account : ref)));
}
