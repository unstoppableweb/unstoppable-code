import { stat } from 'node:fs/promises';
import {
  findLocalInstallReceipt,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
} from '../resource-install-receipts-read';
import {
  PipelineDefinitionSourceError,
  type PipelineDefinitionCopy,
  type PipelineDefinitionWriteContext,
  type PipelineDefinitionWritePort,
} from './definitions';

export { RESOURCE_INSTALL_RECEIPTS_FILE_NAME };

export interface OrganizationCopyGuardOptions {
  readonly receiptsFile: () => string;
  readonly refusal: string;
  readonly unreadable?: string;
}

const NO_RECEIPTS_FILE_ALLOWS_WRITES: boolean = true;

async function fileIdentity(file: string): Promise<string | null> {
  try {
    const stats = await stat(file, { bigint: true });
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return null;
    throw error;
  }
}

export function refuseOrganizationCopies(
  writer: PipelineDefinitionWritePort,
  options: OrganizationCopyGuardOptions,
): PipelineDefinitionWritePort {
  const assertNotOrganizationCopy = async (
    definitionId: string,
  ): Promise<void> => {
    const file = options.receiptsFile();
    let installed: Awaited<ReturnType<typeof findLocalInstallReceipt>>;
    try {
      const before = await fileIdentity(file);
      if (before === null && !NO_RECEIPTS_FILE_ALLOWS_WRITES)
        throw new Error('There is no install receipts file.');
      installed = await findLocalInstallReceipt(
        file,
        'pipelines',
        definitionId,
      );
      if ((await fileIdentity(file)) !== before)
        throw new Error('The install receipts changed while they were read.');
    } catch (error) {
      throw new PipelineDefinitionSourceError(
        'core.pipeline.contextMismatch',
        options.unreadable ?? options.refusal,
        error,
      );
    }
    if (installed?.receipt.ownerContext.kind === 'organization')
      throw new PipelineDefinitionSourceError(
        'core.pipeline.contextMismatch',
        options.refusal,
      );
  };
  const checkDefinition = async (
    definitionId: string,
    context: PipelineDefinitionWriteContext,
  ): Promise<void> => {
    if (context.ownerChecked !== true)
      await assertNotOrganizationCopy(definitionId);
  };
  const checkCopy = async (
    origin: PipelineDefinitionCopy['origin'],
    context: PipelineDefinitionWriteContext,
  ): Promise<void> => {
    if (origin.source === 'user')
      await checkDefinition(origin.definitionId, context);
  };
  type Port = PipelineDefinitionWritePort;
  const copiedText = writer.copiedText?.bind(writer);
  const guardedCopiedText: Port['copiedText'] =
    copiedText &&
    (async (copy, context) => {
      await checkCopy(copy.origin, context);
      return copiedText(copy, context);
    });
  const finishCopy = writer.finishCopy?.bind(writer);
  const guardedFinishCopy: Port['finishCopy'] =
    finishCopy &&
    (async (copy, context) => {
      await checkCopy(copy.origin, context);
      return finishCopy(copy, context);
    });
  const removeUnlisted = writer.removeUnlisted?.bind(writer);
  const guardedRemoveUnlisted: Port['removeUnlisted'] =
    removeUnlisted &&
    (async (definitionId, contentSha256, context) => {
      await checkDefinition(definitionId, context);
      return removeUnlisted(definitionId, contentSha256, context);
    });
  const setRemoteLink = writer.setRemoteLink?.bind(writer);
  const guardedSetRemoteLink: Port['setRemoteLink'] =
    setRemoteLink &&
    (async (definitionId, remote, context) => {
      await checkDefinition(definitionId, context);
      return setRemoteLink(definitionId, remote, context);
    });
  const clearRemoteLinks = writer.clearRemoteLinks?.bind(writer);
  const remoteLinks = writer.remoteLinks?.bind(writer);
  const remoteLinkedDefinitions = writer.remoteLinkedDefinitions?.bind(writer);
  const guardedClearRemoteLinks: Port['clearRemoteLinks'] =
    clearRemoteLinks &&
    (async (remoteId, context) => {
      if (context.ownerChecked !== true) {
        if (!remoteLinkedDefinitions)
          throw new PipelineDefinitionSourceError(
            'core.pipeline.contextMismatch',
            options.unreadable ?? options.refusal,
          );
        for (const definitionId of await remoteLinkedDefinitions(
          remoteId,
          context,
        ))
          await assertNotOrganizationCopy(definitionId);
      }
      return clearRemoteLinks(remoteId, context);
    });
  return {
    upsert: async (write, context) => {
      if (write.definitionId !== null)
        await checkDefinition(write.definitionId, context);
      return writer.upsert(write, context);
    },
    copy: async (copy, context) => {
      await checkCopy(copy.origin, context);
      return writer.copy(copy, context);
    },
    ...(guardedCopiedText && { copiedText: guardedCopiedText }),
    ...(guardedFinishCopy && { finishCopy: guardedFinishCopy }),
    revision: (definitionId) => writer.revision(definitionId),
    delete: async (definitionId, expectedRevision, context) => {
      await checkDefinition(definitionId, context);
      return writer.delete(definitionId, expectedRevision, context);
    },
    ...(guardedRemoveUnlisted && { removeUnlisted: guardedRemoveUnlisted }),
    ...(guardedSetRemoteLink && { setRemoteLink: guardedSetRemoteLink }),
    ...(guardedClearRemoteLinks && {
      clearRemoteLinks: guardedClearRemoteLinks,
    }),
    ...(remoteLinks && { remoteLinks }),
    ...(remoteLinkedDefinitions && { remoteLinkedDefinitions }),
  };
}
