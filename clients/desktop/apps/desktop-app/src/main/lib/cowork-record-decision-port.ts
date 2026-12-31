import { PROJECT_COLORS } from '@canopy/desktop-shared/constants/project-colors';
import type {
  CoworkSidebarItem,
  CoworkWorkspaceSettings,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import { ensureCoworkHomeScaffold } from './chat-project-utils';
import { getWorkspaceDir } from './paths';
import {
  commitW5BoundaryStep,
  w5CompositionLocks,
} from './w5-composition-operation';
import { afterW5Apply, outsideW5CommitScope } from './w5-commit-scope';
import { applyWorkspaceRecordsRemoval } from './workspace-record-decision-port';
import { getWorktreeItemStore } from './worktree-item-store';
import { allocateSafeWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import { workspaceCreationPathOccupied } from './w5-workspace-creation-commit';
import {
  getWorkspaceIndexRepository,
  renameWorkspaceIndexEntry,
} from './sidebar-items';
import {
  getWorkspaceManifestRepository,
  readWorkspaceConfigDetailed,
  updateWorkspaceConfig,
  WorkspaceConfigUnreadableError,
} from './workspace-persistence';
import {
  admitCoworkIndex,
  admitCoworkMetadataEntry,
  admitCoworkMetadataManifest,
  admitCoworkPublishEntry,
  admitCoworkPublishManifest,
  admitCoworkStageEntry,
  admitCoworkStageManifest,
  allocateCoworkMigrationTo,
  applyCoworkCreationIndexTo,
  applyCoworkCreationManifestTo,
  applyCoworkMetadataIndexTo,
  applyCoworkMetadataTo,
  applyCoworkMigrationManifestTo,
  applyCoworkPublishIndexTo,
  applyCoworkPublishManifestTo,
  applyCoworkStageManifestTo,
  checkCoworkDiscardIndex,
  coworkCreationItemFor,
  coworkCreationScaffolds,
  coworkCreationTaken,
  discardsCoworkStaging,
  withUnknownCoworkFields,
} from './worktree-record-decision-apply';
import type {
  CoworkCreationAllocationDecision,
  CoworkCreationDecision,
  CoworkCreationManifestDecision,
  CoworkDefaultNameDecision,
  CoworkDefaultNameOutcome,
  CoworkDiscardDecision,
  CoworkDiscardStatus,
  CoworkIndexDecision,
  CoworkIndexDecisionOutcome,
  CoworkMetadataDecision,
  CoworkMigrationDecision,
  CoworkMigrationManifestDecision,
  CoworkMigrationOutcome,
  CoworkPublishDecision,
  CoworkPublishOutcome,
  CoworkStageDecision,
} from './worktree-record-decisions';

function paletteColor(count: number): string {
  return PROJECT_COLORS[count % PROJECT_COLORS.length];
}

async function preserveCoworkFields(
  workspaceId: string,
  config: WorkspaceConfigFile,
): Promise<CoworkWorkspaceSettings> {
  const raw = await getWorkspaceManifestRepository().read(workspaceId);
  return withUnknownCoworkFields(
    raw.authority === 'ok' ? raw.document.cowork : undefined,
    config,
  );
}

export async function applyCoworkIndexDecision(
  decision: CoworkMigrationDecision,
): Promise<CoworkMigrationOutcome>;
export async function applyCoworkIndexDecision(
  decision: CoworkDefaultNameDecision,
): Promise<CoworkDefaultNameOutcome>;
export async function applyCoworkIndexDecision(
  decision: CoworkIndexDecision,
): Promise<CoworkIndexDecisionOutcome>;
export async function applyCoworkIndexDecision(
  decision: CoworkIndexDecision,
): Promise<CoworkIndexDecisionOutcome> {
  switch (decision.kind) {
    case 'cowork.migration':
      return getWorkspaceIndexRepository().update<CoworkMigrationOutcome>(
        async (snapshot) => {
          admitCoworkIndex(snapshot.authority, snapshot.unserved);
          const allocated = allocateCoworkMigrationTo(
            snapshot.entries,
            decision,
            paletteColor(snapshot.entries.length),
          );
          if (!allocated.entries)
            return { result: { id: allocated.id, created: false } };
          const manifest = await readWorkspaceConfigDetailed(allocated.id);
          if (manifest.authority === 'unreadable')
            throw new WorkspaceConfigUnreadableError(manifest.unserved);
          return {
            result: { id: allocated.id, created: true },
            entries: allocated.entries,
          };
        },
      );
    case 'cowork.default-name':
      return renameWorkspaceIndexEntry(
        decision.workspaceId,
        decision.name,
        decision.onlyWhenNamed,
      );
  }
}

export async function applyCoworkManifestDecision(
  workspaceId: string,
  decision: CoworkMigrationManifestDecision,
): Promise<void> {
  await updateWorkspaceConfig(workspaceId, async (config): Promise<void> => {
    const current = await preserveCoworkFields(workspaceId, config);
    applyCoworkMigrationManifestTo(config, current, decision);
  });
}

export function applyCoworkCreationAllocation(
  decision: CoworkCreationAllocationDecision,
  admit: (workspaceId: string) => void,
): Promise<CoworkSidebarItem> {
  return getWorkspaceIndexRepository().update(async (snapshot) => {
    admitCoworkIndex(snapshot.authority, snapshot.unserved);
    const taken = coworkCreationTaken(snapshot.entries, decision);
    let id = allocateSafeWorkspaceId(decision.name, taken);
    while (await workspaceCreationPathOccupied(getWorkspaceDir(id))) {
      taken.add(id);
      id = allocateSafeWorkspaceId(decision.name, taken);
    }
    admit(id);
    return {
      result: coworkCreationItemFor(
        id,
        {
          count: snapshot.entries.length,
          color: paletteColor(snapshot.entries.length),
        },
        decision,
      ),
    };
  });
}

export function applyCoworkCreationDecision(
  decision: CoworkCreationDecision,
  beforeScaffold: () => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('App is closing'));
  return getWorkspaceIndexRepository().update(async (snapshot) => {
    if (signal?.aborted) throw new Error('App is closing');
    admitCoworkIndex(snapshot.authority, snapshot.unserved);
    const entries = applyCoworkCreationIndexTo(snapshot.entries, decision);
    if (decision.item.owner) {
      if (signal?.aborted) throw new Error('App is closing');
      await applyCoworkCreationManifestDecision(decision.item.id, {
        kind: 'cowork.create.manifest',
        item: decision.item,
      });
    }
    if (coworkCreationScaffolds(decision)) {
      if (signal?.aborted) throw new Error('App is closing');
      beforeScaffold();
      await ensureCoworkHomeScaffold(decision.item.id, signal);
    }
    if (signal?.aborted) throw new Error('App is closing');
    return { result: undefined, entries };
  });
}

export function applyCoworkCreationManifestDecision(
  workspaceId: string,
  decision: CoworkCreationManifestDecision,
): Promise<void> {
  return updateWorkspaceConfig(
    workspaceId,
    (config, read): void =>
      applyCoworkCreationManifestTo(config, read, decision),
    decision.item.owner ? { ownership: 'replace' } : undefined,
  );
}

export function applyCoworkStageDecision(
  decision: CoworkStageDecision,
): Promise<boolean> {
  return getWorkspaceIndexRepository().update(async (snapshot) => {
    admitCoworkIndex(snapshot.authority, snapshot.unserved);
    const indexed = admitCoworkStageEntry(snapshot.entries, decision);
    const created = await updateWorkspaceConfig(
      decision.item.id,
      async (config, read): Promise<boolean> => {
        admitCoworkStageManifest(config, read, decision);
        if (read.authority !== 'absent')
          await preserveCoworkFields(decision.item.id, config);
        return applyCoworkStageManifestTo(
          config,
          read,
          indexed !== undefined,
          decision,
        );
      },
      { ownership: 'replace' },
    );
    return { result: created };
  });
}

export function applyCoworkPublishDecision(
  decision: CoworkPublishDecision,
  precheck?: () => Promise<void>,
): Promise<CoworkPublishOutcome> {
  return getWorkspaceIndexRepository().update(async (snapshot) => {
    admitCoworkIndex(snapshot.authority, snapshot.unserved);
    await precheck?.();
    const entry = admitCoworkPublishEntry(snapshot.entries, decision);
    const outcome = await updateWorkspaceConfig(
      decision.workspaceId,
      async (config, read): Promise<CoworkPublishOutcome> => {
        admitCoworkPublishManifest(config, read, decision);
        await preserveCoworkFields(decision.workspaceId, config);
        return applyCoworkPublishManifestTo(
          config,
          {
            entry,
            count: snapshot.entries.length,
            color: paletteColor(snapshot.entries.length),
          },
          decision,
        );
      },
      { ownership: 'replace', shouldWrite: (result) => result.changed },
    );
    const entries = applyCoworkPublishIndexTo(snapshot.entries, entry, outcome);
    return { result: outcome, ...(entries ? { entries } : {}) };
  });
}

export function applyCoworkMetadataDecision(
  decision: CoworkMetadataDecision,
): Promise<void> {
  return getWorkspaceIndexRepository().update(async (snapshot) => {
    admitCoworkIndex(snapshot.authority, snapshot.unserved);
    const entry = admitCoworkMetadataEntry(snapshot.entries, decision);
    await updateWorkspaceConfig(
      decision.workspaceId,
      async (config, read): Promise<void> => {
        admitCoworkMetadataManifest(config, read);
        const settings = await preserveCoworkFields(
          decision.workspaceId,
          config,
        );
        applyCoworkMetadataTo(config, settings, decision);
      },
    );
    const entries = applyCoworkMetadataIndexTo(
      snapshot.entries,
      entry,
      decision,
    );
    return { result: undefined, ...(entries ? { entries } : {}) };
  });
}

export function applyCoworkDiscardDecision(
  decision: CoworkDiscardDecision,
): Promise<CoworkDiscardStatus> {
  const discardStagingRecords = async (): Promise<CoworkDiscardStatus> => {
    const status =
      await getWorkspaceIndexRepository().update<CoworkDiscardStatus>(
        async (snapshot) => {
          const held = checkCoworkDiscardIndex(
            snapshot.authority,
            snapshot.entries,
            decision,
          );
          if (held) return { result: held };
          const matches = await getWorkspaceManifestRepository().serialize(
            decision.workspaceId,
            async (): Promise<boolean> => {
              const read = await readWorkspaceConfigDetailed(
                decision.workspaceId,
              );
              return discardsCoworkStaging(
                {
                  authority: read.authority,
                  ownerMalformed: read.ownerMalformed,
                  type: read.config.type,
                  owner: read.config.owner,
                },
                decision,
              );
            },
          );
          return { result: matches ? 'removed' : 'kept' };
        },
      );
    if (status !== 'removed') return status;
    await outsideW5CommitScope(() =>
      getWorktreeItemStore().purge({
        scope: 'workspace',
        workspaceId: decision.workspaceId,
        stage: 'items',
      }),
    );
    await applyWorkspaceRecordsRemoval(decision.workspaceId, {
      kind: 'workspace.delete.records',
    });
    await afterW5Apply(() =>
      getWorktreeItemStore().purge({
        scope: 'workspace',
        workspaceId: decision.workspaceId,
        stage: 'folder',
        worktreeIds: [],
      }),
    );
    return status;
  };
  return commitW5BoundaryStep(
    { operation: 'core.workspace.create' },
    w5CompositionLocks({
      index: true,
      manifests: [decision.workspaceId],
      lists: [decision.workspaceId],
    }),
    discardStagingRecords,
  );
}
