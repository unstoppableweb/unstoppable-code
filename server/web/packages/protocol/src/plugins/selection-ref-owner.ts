import { z } from 'zod';

export interface OrganizationSelectionRefOwner {
  type: 'organization';
  organizationId: string;
}

export type SelectionRefOwner = OrganizationSelectionRefOwner;

const ORGANIZATION_ID_MAX_LENGTH = 256;

export const SelectionRefOwnerSchema = z.strictObject({
  type: z.literal('organization'),
  organizationId: z.string().min(1).max(ORGANIZATION_ID_MAX_LENGTH),
});

export function readSelectionRefOwner(
  entry: Readonly<Record<string, unknown>>,
): { ok: true; owner: SelectionRefOwner | undefined } | { ok: false } {
  if (entry.owner === undefined) {
    return { ok: true, owner: undefined };
  }
  const parsed = SelectionRefOwnerSchema.safeParse(entry.owner);
  if (!parsed.success) return { ok: false };
  const organizationId = parsed.data.organizationId.trim();
  if (!organizationId) return { ok: false };
  return { ok: true, owner: { type: 'organization', organizationId } };
}

export function selectionRefOwnerKey(
  owner: SelectionRefOwner | undefined,
): string {
  return owner ? `organization:${owner.organizationId}` : '';
}

export function sameSelectionRefOwner(
  a: SelectionRefOwner | undefined,
  b: SelectionRefOwner | undefined,
): boolean {
  return selectionRefOwnerKey(a) === selectionRefOwnerKey(b);
}

export function withSelectionRefOwner<Ref extends object>(
  ref: Ref,
  owner: SelectionRefOwner | undefined,
): Ref & { owner?: SelectionRefOwner } {
  return owner ? { ...ref, owner } : ref;
}
