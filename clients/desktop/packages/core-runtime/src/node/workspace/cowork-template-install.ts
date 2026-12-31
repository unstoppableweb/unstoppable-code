import type {
  CoreCoworkTemplateInstallApplyParams,
  CoreCoworkTemplateInstallSeed,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { validateId } from '../identifiers';
import { isJsonObject } from '../w5/file-store';
import type { StoredWorkspaceIndexRepository } from '../w5/workspace-index-repository';
import type { WorkspaceManifestRepository } from '../w5/workspace-manifest-repository';
import { orderManifestKeys, projectItemFromManifest } from './cowork-provision';
import type { CanopyJsonValue } from '@canopy/protocol/canopy-core';

export interface CoworkTemplateInstallW5Deps {
  readonly index: Pick<StoredWorkspaceIndexRepository, 'update'>;
  readonly manifests: Pick<
    WorkspaceManifestRepository,
    'serialize' | 'read' | 'replaceDocument'
  >;
}

const NEVER = { kind: 'never' } as const;

function notFound(message = 'Chat project not found'): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.workspace.cowork.notFound',
    message,
    retry: NEVER,
  });
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.workspace.cowork.unavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

function seededSettings(
  current: unknown,
  seed: CoreCoworkTemplateInstallSeed,
): Record<string, unknown> {
  const next: Record<string, unknown> = isJsonObject(current)
    ? { ...current }
    : {};
  next.description = seed.description;
  next.starterPrompts = seed.starterPrompts;
  if (seed.startPage === undefined) delete next.startPage;
  else next.startPage = seed.startPage;
  return next;
}

export async function applyCoworkTemplateInstallInW5(
  deps: CoworkTemplateInstallW5Deps,
  params: CoreCoworkTemplateInstallApplyParams,
): Promise<{ readonly item: Record<string, CanopyJsonValue> }> {
  validateId(params.workspaceId, 'workspaceId');
  const { change } = params;
  return deps.index.update(async (snapshot) => {
    if (snapshot.authority !== 'ok' && snapshot.authority !== 'absent')
      throw unavailable('The workspace index is unavailable');
    const entry = snapshot.entries.find(
      (candidate) =>
        candidate.id === params.workspaceId && candidate.type === 'cowork',
    );
    if (!entry) throw notFound();
    const color =
      change.kind === 'seed' && change.seed.color !== undefined
        ? change.seed.color
        : undefined;
    const nextEntry =
      color !== undefined && color !== entry.color
        ? { ...entry, color }
        : entry;
    const item = await deps.manifests.serialize(
      params.workspaceId,
      async () => {
        const read = await deps.manifests.read(params.workspaceId);
        if (read.authority === 'unreadable')
          throw unavailable('The workspace configuration is unavailable');
        if (
          read.authority === 'absent' ||
          !isJsonObject(read.document) ||
          read.document.type !== 'cowork'
        )
          throw notFound();
        const next: Record<string, unknown> = { ...read.document };
        next.defaultPluginSelections = params.defaultPluginSelections;
        if (change.kind === 'seed') {
          next.cowork = seededSettings(read.document.cowork, change.seed);
          if (change.origin.kind === 'template') {
            next.installedFromTemplateExternalId = change.origin.externalId;
            if (change.origin.complete)
              next.installedFromTemplateContentHash = change.origin.contentHash;
            else delete next.installedFromTemplateContentHash;
          } else {
            next.seededFromBlueprintExternalId = change.origin.externalId;
          }
        } else {
          if (
            read.document.installedFromTemplateExternalId !== change.externalId
          )
            throw notFound('This project is not an install of that template');
          next.installedFromTemplateContentHash = change.contentHash;
        }
        const ordered = orderManifestKeys(next);
        await deps.manifests.replaceDocument(params.workspaceId, ordered, read);
        return projectItemFromManifest(nextEntry, ordered);
      },
    );
    return nextEntry === entry
      ? { result: { item } }
      : {
          result: { item },
          entries: snapshot.entries.map((candidate) =>
            candidate === entry ? nextEntry : candidate,
          ),
        };
  });
}
