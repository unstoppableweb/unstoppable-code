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
  /** The data root's install receipts file. */
  readonly receiptsFile: () => string;
  /** What a write to an organization's copy answers. */
  readonly refusal: string;
  /** What a write answers when the receipts can't be read; `refusal` by default. */
  readonly unreadable?: string;
}

/**
 * No receipts file, before and after the read, means nothing was ever
 * installed: Electron main writes the file on the first install.
 * ruled that this allows the write, as the CLI's in-process client always
 * has (3 Dec 2026). This is the one place that decides it.
 */
const NO_RECEIPTS_FILE_ALLOWS_WRITES: boolean = true;

/** The file as it stands, to tell a read from a write that raced it. */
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

/**
 * Refuses to change, delete or copy a definition installed from an
 * organization's share (CAN-7526). The desktop re-checks the share and the
 * workspace's policy before such a write; a writer without it can do
 * neither, so it fails closed, also when the receipts can't be read or
 * change while they are read. It reads them again for every write. A write
 * the owner already checked (CAN-7524) is the desktop's, and passes.
 */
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
  // Every optional method the writer has is kept, behind the same check as
  // its mandatory counterpart (CAN-7524), so none is dropped on the way.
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
  // A clear names a share, not a definition, so an unchecked one checks
  // every definition it would unlink, and fails closed when it can't list
  // them (CAN-7524).
  const clearRemoteLinks = writer.clearRemoteLinks?.bind(writer);
  // Reading the links writes nothing.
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
