import {
  CORE_WORKTREE_RESIDUE_ERROR_KINDS,
  CORE_WORKTREE_RESIDUE_LIMITS,
  CoreWorktreeResidueParamsSchema,
  type CoreWorktreeResidueErrorCode,
  type CoreWorktreeResidueParams,
  type CoreWorktreeResidueResult,
  type CoreWorktreeResidueWarning,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  ContainedResidueFs,
  ioError,
  type ReadBudget,
  type ResidueConfinedFs,
} from './contained-fs';
import { captureOwners, sourceComplete } from './owners';
import { residueRoots } from './layout';
import { scanResidue } from './scan';
import { revalidateResidue } from './classify';
import { boundResidueEntries, encodeResidueName } from './encode';
import type { WorktreeResidueModuleOptions } from './index';
const sentinels = new Set([
  'app-advisor',
  'plan-explore-chat',
  'code-review-chat',
  'pipeline-editor',
  'shared-container-viewer',
]);
function refuse(code: CoreWorktreeResidueErrorCode): never {
  throw new CanopyOperationError({
    kind: CORE_WORKTREE_RESIDUE_ERROR_KINDS[code],
    code,
    message: 'The worktree residue report cannot inspect this workspace.',
    retry: { kind: 'never' },
  });
}
function warningsUnique(
  warnings: CoreWorktreeResidueWarning[],
): CoreWorktreeResidueWarning[] {
  return [
    ...new Map(
      warnings.map((warning) => [JSON.stringify(warning), warning]),
    ).values(),
  ].slice(0, 200);
}
export async function getWorktreeResidue(
  options: WorktreeResidueModuleOptions,
  input: CoreWorktreeResidueParams,
  signal?: AbortSignal,
  deadlineAt?: string,
): Promise<CoreWorktreeResidueResult> {
  const { workspaceId } = CoreWorktreeResidueParamsSchema.parse(input);
  const platform = options.platform;
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32')
    refuse('core.worktree.residue.confinementUnavailable');
  // Windows reads only through the host's asynchronous handle-confined
  // calls; without them the report refuses instead of reading by path.
  let confined: ResidueConfinedFs | undefined;
  if (platform === 'win32') {
    let loaded: ResidueConfinedFs | null = null;
    try {
      loaded = options.confinedFs?.() ?? null;
    } catch {
      loaded = null;
    }
    if (!loaded?.available)
      refuse('core.worktree.residue.confinementUnavailable');
    confined = loaded;
  }
  if (sentinels.has(workspaceId))
    refuse('core.worktree.residue.unsupportedWorkspace');
  const start = Date.now();
  const clientDeadline = deadlineAt ?? input._meta?.deadlineAt;
  const duration = Math.max(
    0,
    Math.min(
      40000,
      clientDeadline ? Date.parse(clientDeadline) - start - 8000 : 40000,
    ),
  );
  const deadline = start + duration;
  const captureDeadline = Math.min(
    start + 30000,
    deadline - Math.min(2000, duration / 10),
  );
  const fs = new ContainedResidueFs(options.dataRoot, platform, confined);
  const workspace = fs.join(options.dataRoot, 'workspaces', workspaceId);
  let directoryExists = true;
  try {
    await fs.anchor(options.dataRoot);
  } catch {
    refuse('core.worktree.residue.unsafeRoot');
  }
  try {
    await fs.anchor(workspace);
  } catch (error) {
    if (ioError(error).state === 'absent') directoryExists = false;
    else refuse('core.worktree.residue.unsafeRoot');
  }
  const budget: ReadBudget = {
    deadline,
    signal,
    entries: 0,
    entryLimit: 20000,
    markerBytes: 0,
  };
  if (directoryExists) {
    let workEntries = false;
    try {
      workEntries = await fs.presence(fs.join(workspace, 'work-entries.json'));
    } catch (error) {
      if (ioError(error).state !== 'absent')
        refuse('core.worktree.residue.unsafeRoot');
    }
    if (workEntries) refuse('core.worktree.residue.unsupportedWorkspace');
  }
  const a = await captureOwners(
    fs,
    workspaceId,
    options.rows,
    budget,
    captureDeadline,
  );
  if (!directoryExists && !a.indexHasWorkspace && sourceComplete(a.rows.source))
    refuse('core.worktree.residue.workspaceNotFound');
  if (a.cowork) refuse('core.worktree.residue.unsupportedWorkspace');
  budget.deadline = start + duration * 0.75;
  const scan = await scanResidue(
    fs,
    residueRoots(options.dataRoot, workspaceId, a.checkoutRoot, platform),
    budget,
    new Set(a.ignoredSlots),
  );
  budget.deadline = deadline;
  const b = await captureOwners(
    fs,
    workspaceId,
    options.rows,
    budget,
    captureDeadline,
  );
  if (b.cowork) refuse('core.worktree.residue.unsupportedWorkspace');
  const warnings = [...a.warnings, ...scan.warnings, ...b.warnings];
  let changed = false;
  for (const key of ['rows', 'archives', 'journals', 'taskSlots'] as const) {
    if (a[key].fingerprint !== b[key].fingerprint) {
      changed = true;
      warnings.push({ code: 'owners-changed-during-scan' });
    }
  }
  // A name no supported host can produce is reported, never encoded.
  const named = scan.entries.filter((entry) => {
    if (entry.disk.name.length <= CORE_WORKTREE_RESIDUE_LIMITS.nameBytes)
      return true;
    warnings.push({ code: 'unsafe-entry', root: entry.root.id });
    return false;
  });
  const classified = named.map((entry) => {
    // The classification supplies the reason; match is internal to parsing.
    const { key, keyKind, sidecar, note } = entry.parsed;
    const classification = revalidateResidue(entry, a, b, start, platform);
    if (classification.alsoClaimedBy?.length)
      warnings.push({ code: 'ambiguous-owner', root: entry.root.id });
    if (classification.reason === 'unsafe-entry')
      warnings.push({ code: 'unsafe-entry', root: entry.root.id });
    if (classification.reason === 'case-alias')
      warnings.push({ code: 'case-alias', root: entry.root.id });
    return {
      root: entry.root.id,
      ...encodeResidueName(entry.disk.name),
      ...(key !== undefined && { key }),
      keyKind,
      ...(sidecar !== undefined && { sidecar }),
      ...(note !== undefined && { note }),
      kind: entry.disk.kind,
      ...classification,
    };
  });
  const bounded = boundResidueEntries(classified);
  if (bounded.truncated) warnings.push({ code: 'result-truncated' });
  const owners = {
    rows: sourceComplete(b.rows.source) ? a.rows.source : b.rows.source,
    archives: sourceComplete(b.archives.source)
      ? a.archives.source
      : b.archives.source,
    journals: sourceComplete(b.journals.source)
      ? a.journals.source
      : b.journals.source,
    taskSlots: sourceComplete(b.taskSlots.source)
      ? a.taskSlots.source
      : b.taskSlots.source,
  };
  const complete =
    !changed &&
    !bounded.truncated &&
    Object.values(owners).every(sourceComplete) &&
    scan.coverage.every(
      (root) =>
        root.state === 'scanned' ||
        root.state === 'absent' ||
        root.state === 'not-in-scope',
    ) &&
    classified.every((entry) => entry.class !== 'unclassified') &&
    warnings.every((warning) => warning.code === 'ambiguous-owner');
  return {
    version: 1,
    workspaceId,
    scannedAt: new Date(start).toISOString(),
    status: complete ? 'complete' : 'incomplete',
    rowsVia: 'w5-capture',
    owners,
    coverage: scan.coverage,
    ...bounded,
    warnings: warningsUnique(warnings),
  };
}
