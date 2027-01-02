import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  InstallReceipt,
  ResourceContextInput,
} from '@canopy/desktop-shared/node';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { createHash } from 'node:crypto';
import type {
  InstalledSkillInfo,
  SharedSkillDetail,
  DesktopSharedSkillDetail,
} from '@canopy/desktop-shared/types/skills';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import {
  isInstallReceipt,
  normalizeInstallReceiptDisplayNames,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { listCapabilityPackageInstalls } from '../pipelines/pipeline-package-install-store';
import { getDataDir } from '../lib/paths';
import {
  assertSkillContext,
  assertSkillContextSnapshot,
  skillContextSnapshot,
  skillResourceContextEnabled,
} from './resource-lanes';
import {
  getSharedSkill,
  getSharedSkillForContext,
} from './canopy-server-client';
import { classifyInstalledResourceOrigin } from '../lib/resource-install-context';
import { hasPendingSkillReplacement } from './skill-replacement-state';

export async function getSharedSkillWithInstallState(
  remoteId: string,
): Promise<DesktopSharedSkillDetail> {
  if (!skillResourceContextEnabled()) return getSharedSkill(remoteId);
  const snapshot = await skillContextSnapshot();
  const detail = await getSharedSkill(remoteId);
  await assertSkillContext({ owner: detail.owner });
  const copies = await getSharedSkillInstallIds(detail.id, true);
  await assertSkillContextSnapshot(snapshot);
  return { ...detail, installedCopyIds: Array.from(copies).sort() };
}

export async function assertStoredSkillContext(
  localId: string,
  projectId?: string,
  expired?: () => boolean,
  context?: WorkspaceContext,
  signal?: AbortSignal,
): Promise<void> {
  if (!skillResourceContextEnabled()) return;
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  const binding = await createResourceInstallReceiptsStore(
    accountId ?? 'signed-out',
  ).findLocal('skills', localId);
  if (!binding) {
    await assertSkillContext(
      {
        owner: { type: 'user', id: 'local', name: null },
      },
      projectId,
      context,
    );
    return;
  }
  if (!accountId || binding.accountId !== accountId) {
    throw new Error('Skill unavailable (access-removed)');
  }
  if (expired?.())
    throw new Error("Couldn't check the skill in time. Try again.");
  const detail = context
    ? await getSharedSkillForContext(binding.receipt.remoteId, context)
    : await getSharedSkill(binding.receipt.remoteId, undefined, signal);
  await assertSkillContext(
    {
      owner: detail.owner,
      provenance: binding.receipt,
    },
    projectId,
    context,
  );
}

export async function getSharedSkillInstallIds(
  remoteId: string,
  primaryOnly = false,
): Promise<Set<string>> {
  if (!skillResourceContextEnabled()) return new Set();
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  if (!accountId) throw new Error('Skill unavailable (access-removed)');
  const receipt = await createResourceInstallReceiptsStore(accountId).find(
    'skills',
    remoteId,
    true,
  );
  if (receipt && receipt.localResourceIds === undefined)
    throw new Error(
      'Skill unavailable (missing-copy). Restore the installed copy and review the skill again.',
    );
  const active =
    receipt?.localResourceIds?.filter(
      (id) => !receipt.uninstalledLocalResourceIds?.includes(id),
    ) ?? [];
  if (!primaryOnly || !receipt) return new Set(active);
  const legacyIds = active.filter(
    (id) => receipt.localResourceRoles?.[id] === undefined,
  );
  const packages = legacyIds.length
    ? await listCapabilityPackageInstalls(getDataDir())
    : [];
  const legacyPrimaries = new Set(
    packages.flatMap((record) =>
      record.owner.kind === 'skill' && record.originExternalId === remoteId
        ? [`custom:app/${record.owner.localId}`]
        : [],
    ),
  );
  return new Set(
    active.filter((id) => {
      const role = receipt.localResourceRoles?.[id];
      return (
        role === 'primary' ||
        (role === undefined &&
          (legacyPrimaries.size === 0 || legacyPrimaries.has(id)))
      );
    }),
  );
}

export async function recordSharedSkillInstall(
  detail: SharedSkillDetail,
  localId: string,
  localContentHash = createHash('sha256').update(detail.rawSkill).digest('hex'),
  contextSnapshot?: string,
  role: 'primary' | 'dependency' = 'primary',
): Promise<(() => Promise<void>) | undefined> {
  if (contextSnapshot !== undefined)
    await assertSkillContextSnapshot(contextSnapshot);
  if (!skillResourceContextEnabled()) {
    if (contextSnapshot !== undefined)
      throw new Error('Skill unavailable (replacement-unsupported)');
    return;
  }
  await assertSkillContext({ owner: detail.owner });
  const account = await readCanopyCloudAccountWithStatus();
  if (contextSnapshot !== undefined)
    await assertSkillContextSnapshot(contextSnapshot);
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  if (!accountId) throw new Error('Skill unavailable (access-removed)');
  const owner = classifyResourceOwner(detail.owner, { strict: true });
  if (owner === 'unknown')
    throw new Error('Skill unavailable (unknown-provenance)');
  const store = createResourceInstallReceiptsStore(accountId);
  const previous = await store.find('skills', detail.id, true);
  const receipt: InstallReceipt = {
    family: 'skills',
    remoteId: detail.id,
    localResourceIds: [localId],
    shareScope: detail.shareScope ?? 'private',
    ownerContext:
      typeof owner === 'object'
        ? { kind: 'organization', organizationId: owner.organizationId }
        : { kind: 'personal' },
    hash: createHash('sha256').update(detail.rawSkill).digest('hex'),
    localContentHashes: { [localId]: localContentHash },
    localResourceRoles: {
      [localId]:
        previous?.localResourceRoles?.[localId] === 'primary'
          ? 'primary'
          : role,
    },
    authorizedAt: new Date().toISOString(),
    ...normalizeInstallReceiptDisplayNames({
      sharedByName: detail.createdBy.name ?? undefined,
      ownerName:
        detail.owner.type === 'team'
          ? (detail.owner.organization.name ?? undefined)
          : detail.owner.type === 'organization'
            ? (detail.owner.name ?? undefined)
            : undefined,
      teamName:
        detail.owner.type === 'team'
          ? (detail.owner.name ?? undefined)
          : undefined,
    }),
  };
  if (contextSnapshot !== undefined)
    await assertSkillContextSnapshot(contextSnapshot);
  await store.record(receipt);
  return (): Promise<void> => store.rollbackInstall(receipt, previous);
}

export interface SkillRemovalBinding {
  accountId: string;
  receipt: InstallReceipt;
}

export async function prepareSkillUninstall(
  localId: string,
  context?: WorkspaceContext,
): Promise<SkillRemovalBinding | null> {
  if (!skillResourceContextEnabled()) return null;
  const snapshot =
    context === undefined ? await skillContextSnapshot() : undefined;
  await assertStoredSkillContext(localId, undefined, undefined, context);
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  const store = createResourceInstallReceiptsStore(accountId ?? 'signed-out');
  const binding = await store.findLocal('skills', localId);
  if (binding && (!accountId || binding.accountId !== accountId))
    throw new Error('Skill unavailable (access-removed)');
  if (snapshot !== undefined) await assertSkillContextSnapshot(snapshot);
  else await assertStoredSkillContext(localId, undefined, undefined, context);
  return binding ?? null;
}

export async function recordSkillRemoval(
  binding: SkillRemovalBinding,
  localId: string,
): Promise<void> {
  const { receipt } = binding;
  await createResourceInstallReceiptsStore(binding.accountId).record({
    ...receipt,
    localResourceIds: [localId],
    uninstalledLocalResourceIds: [localId],
    localContentHashes: receipt.localContentHashes?.[localId]
      ? { [localId]: receipt.localContentHashes[localId] }
      : undefined,
    localResourceRoles: receipt.localResourceRoles?.[localId]
      ? { [localId]: receipt.localResourceRoles[localId] }
      : undefined,
  });
}

export async function annotateSharedSkillInstalls(
  rows: InstalledSkillInfo[],
): Promise<InstalledSkillInfo[]> {
  if (!skillResourceContextEnabled()) return rows;
  try {
    const account = await readCanopyCloudAccountWithStatus();
    if (account.status !== 'ok') throw new Error('Account verification failed');
    const accountId =
      account.status === 'ok' ? account.entry?.account?.id : undefined;
    if (!accountId) return rows;
    const receipts =
      await createResourceInstallReceiptsStore(accountId).listForAccount(true);
    const bindings = new Map<string, { receipt: InstallReceipt; at: number }>();
    for (const receipt of receipts) {
      if (receipt.family !== 'skills') continue;
      const at = Date.parse(receipt.authorizedAt);
      for (const localId of receipt.localResourceIds ?? []) {
        const current = bindings.get(localId);
        if (current === undefined || at > current.at)
          bindings.set(localId, { receipt, at });
      }
    }
    if (bindings.size === 0) return rows;
    const packages = await listCapabilityPackageInstalls(getDataDir());
    return await Promise.all(
      rows.map(async (row) => {
        const receipt = bindings.get(`${row.sourceId}/${row.name}`)?.receipt;
        if (receipt === undefined) return row;
        const remoteId = receipt.remoteId;
        const installed = packages.find(
          (record) =>
            record.owner.kind === 'skill' &&
            record.owner.localId === row.name &&
            record.originExternalId === remoteId &&
            record.supportingFilesComplete !== false &&
            record.distributionMode !== 'definition_only',
        );
        return {
          ...row,
          installedFromShare: {
            remoteId,
            ...((await hasPendingSkillReplacement(row.name))
              ? { replacementPending: true }
              : {}),
            shareScope: receipt.shareScope,
            ownerContext: receipt.ownerContext,
            ...(receipt.localContentHashes?.[`${row.sourceId}/${row.name}`]
              ? {
                  contentHash:
                    receipt.localContentHashes[`${row.sourceId}/${row.name}`],
                }
              : receipt.localResourceIds?.length === 1 &&
                  !receipt.localContentHashes
                ? { contentHash: receipt.hash }
                : {}),
            authorizedAt: receipt.authorizedAt,
            ...normalizeInstallReceiptDisplayNames(receipt),
            ...(installed?.packageDigest
              ? { packageDigest: installed.packageDigest }
              : {}),
          },
        };
      }),
    );
  } catch {
    throw new Error(
      'Skill install verification failed. Try loading skills again.',
    );
  }
}

export async function hasSkillInstallReceipt(
  localId: string,
): Promise<boolean> {
  if (!skillResourceContextEnabled()) return false;
  const account = await readCanopyCloudAccountWithStatus();
  if (account.status !== 'ok') return true;
  const accountId = account.entry?.account?.id;
  const binding = await createResourceInstallReceiptsStore(
    accountId ?? 'signed-out',
  ).findLocal('skills', localId);
  return binding !== undefined;
}

export interface SkillOriginPlan {
  accountId: string;
  destination: string;
  receipt: InstallReceipt;
  previous: InstallReceipt;
}

export function isSkillOriginPlan(value: unknown): value is SkillOriginPlan {
  return (
    typeof value === 'object' &&
    value !== null &&
    'accountId' in value &&
    typeof value.accountId === 'string' &&
    'destination' in value &&
    typeof value.destination === 'string' &&
    'receipt' in value &&
    isInstallReceipt(value.receipt) &&
    'previous' in value &&
    isInstallReceipt(value.previous)
  );
}

function originCopy(
  row: InstallReceipt,
  destination: string,
  hash: string | undefined,
  role: SkillResourceRole,
): InstallReceipt {
  return {
    ...row,
    localResourceIds: [destination],
    ...(row.uninstalledLocalResourceIds
      ? { uninstalledLocalResourceIds: [] }
      : {}),
    localContentHashes: hash ? { [destination]: hash } : undefined,
    localResourceRoles: { [destination]: role },
  };
}

type SkillResourceRole = NonNullable<
  InstallReceipt['localResourceRoles']
>[string];

export async function planSkillInstallOriginCopy(
  source: string,
  destination: string,
): Promise<SkillOriginPlan | undefined> {
  if (!skillResourceContextEnabled()) return undefined;
  await assertStoredSkillContext(source);
  const account = await readCanopyCloudAccountWithStatus();
  const id = account.status === 'ok' ? account.entry?.account?.id : undefined;
  if (!id) return undefined;
  const store = createResourceInstallReceiptsStore(id);
  const binding = await store.findLocal('skills', source);
  if (binding) {
    const hash = binding.receipt.localContentHashes?.[source];
    const role =
      binding.receipt.localResourceRoles?.[source] ??
      ((await getSharedSkillInstallIds(binding.receipt.remoteId, true)).has(
        source,
      )
        ? 'primary'
        : 'dependency');
    const plan: SkillOriginPlan = {
      accountId: id,
      destination,
      receipt: originCopy(binding.receipt, destination, hash, role),
      previous: binding.receipt,
    };
    if ((await skillOriginBinding(plan)) === 'foreign')
      throw new Error(
        "Couldn't rename the skill because another installed skill's record uses that name. Choose another name.",
      );
    return plan;
  }
  return undefined;
}

export async function skillOriginBinding(
  plan: SkillOriginPlan,
): Promise<'ours' | 'foreign' | 'unbound'> {
  const binding = await createResourceInstallReceiptsStore(
    plan.accountId,
  ).findLocal('skills', plan.destination);
  if (!binding) return 'unbound';
  if (
    binding.accountId !== plan.accountId ||
    binding.receipt.remoteId !== plan.receipt.remoteId
  )
    return 'foreign';
  return binding.receipt.uninstalledLocalResourceIds?.includes(plan.destination)
    ? 'unbound'
    : 'ours';
}

export async function skillOriginSnapshot(localId: string): Promise<string> {
  if (!skillResourceContextEnabled()) return 'null';
  return JSON.stringify(
    (await createResourceInstallReceiptsStore('any').findLocal(
      'skills',
      localId,
    )) ?? null,
  );
}

export async function applySkillInstallOriginCopy(
  plan: SkillOriginPlan,
): Promise<void> {
  const store = createResourceInstallReceiptsStore(plan.accountId);
  const current = await store.find('skills', plan.receipt.remoteId);
  if (!current) return store.record(plan.receipt);
  const { destination } = plan;
  await store.record(
    originCopy(
      current,
      destination,
      plan.receipt.localContentHashes?.[destination],
      plan.receipt.localResourceRoles?.[destination] ?? 'dependency',
    ),
  );
}

export function undoSkillInstallOriginCopy(
  plan: SkillOriginPlan,
): Promise<void> {
  return createResourceInstallReceiptsStore(plan.accountId).rollbackInstall(
    plan.receipt,
    plan.previous,
  );
}

const STORED_SKILL_FILTER_PASSES = 3;

export async function filterStoredSkillContexts<
  T extends { sourceId: string; name: string },
>(rows: T[], context?: WorkspaceContext | null): Promise<T[]> {
  if (context === null || !skillResourceContextEnabled()) return rows;
  if (context !== undefined) {
    const epoch = getWorkspaceContextService().accountEpoch();
    const allowed = await filterRowsInContext(rows, context);
    if (epoch !== getWorkspaceContextService().accountEpoch())
      throw new Error('Skill unavailable (account-changed)');
    return rows.filter((_row, index) => allowed[index]);
  }
  for (let pass = 1; ; pass++) {
    const snapshot = await skillContextSnapshot();
    const allowed = await filterRowsInContext(rows);
    if (pass === STORED_SKILL_FILTER_PASSES)
      await assertSkillContextSnapshot(snapshot);
    else if (snapshot !== (await skillContextSnapshot())) continue;
    return rows.filter((_row, index) => allowed[index]);
  }
}

function filterRowsInContext<T extends { sourceId: string; name: string }>(
  rows: T[],
  context?: WorkspaceContext,
): Promise<boolean[]> {
  return Promise.all(
    rows.map(async (row): Promise<boolean> => {
      try {
        await assertStoredSkillContext(
          `${row.sourceId}/${row.name}`,
          undefined,
          undefined,
          context,
        );
        return true;
      } catch {
        return false;
      }
    }),
  );
}

export async function filterPersonalStoredSkills<
  T extends { sourceId: string; name: string },
>(rows: T[]): Promise<T[]> {
  const origins = await Promise.all(
    rows.map((row) =>
      classifyInstalledResourceOrigin('skills', `${row.sourceId}/${row.name}`),
    ),
  );
  return rows.filter((_row, index) => origins[index] !== 'excluded');
}

export async function assertSkillShareOrigin(
  localId: string,
  destinationOwner: unknown,
): Promise<void> {
  if (!skillResourceContextEnabled()) return;
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  const binding = await createResourceInstallReceiptsStore(
    accountId ?? 'signed-out',
  ).findLocal('skills', localId);
  if (binding?.receipt.ownerContext.kind !== 'organization') return;
  const resource: ResourceContextInput['resource'] = {
    owner: { type: 'system' },
    provenance: binding.receipt,
  };
  const owner = classifyResourceOwner(destinationOwner, { strict: true });
  const { getResourceContextPolicyService } =
    await import('../services/resource-context-policy-service');
  const decision = await getResourceContextPolicyService().decide({
    resource,
    invocation: {
      mode: 'foreground',
      context: getWorkspaceContextService().getState().context,
    },
    target: {
      workspaceOwner:
        typeof owner === 'object'
          ? { kind: 'organization', organizationId: owner.organizationId }
          : { kind: 'personal' },
    },
  });
  if (!decision.allow)
    throw new Error(`Skill unavailable (${decision.reason})`);
}
