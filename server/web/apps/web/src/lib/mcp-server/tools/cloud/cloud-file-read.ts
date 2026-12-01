import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { type ToolServiceOutcome } from '../../define-tool';
import { resolveCloudEntity } from '../../cloud-entity-identities';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { authorityReadMetadata, isSandboxRelativePath } from './common';
import {
  boundCloudFileReadContent,
  mapCloudFileReadError,
} from './file-helpers';

import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostFileReadInput,
  HostFileReadResult,
} from '../../host-wire/task-chat';
import { resolveCloudFileScope } from './file-scope';
import { downloadCloudWorkspaceFile } from '@/lib/cloud/cloud-workspace-files';
import {
  readBoundedDeliverableBytes,
  decodeDeliverableUtf8,
} from './deliverable-helpers';

const TASK_NOT_FOUND = 'This task was not found.';
const FILES_UNAVAILABLE = 'Task files could not be loaded.';

async function run(
  input: HostFileReadInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostFileReadResult>> {
  try {
    const resolved = await resolveCloudFileScope(context, input);
    if (!resolved.ok) return resolved;

    const file = await resolveCloudEntity(context, {
      entityKind: 'FILE',
      parentNamespace: resolved.scopeId,
      externalId: input.fileId,
    });
    if (
      file === null ||
      !isCanonicalUuid(input.fileId) ||
      !isSandboxRelativePath(file.localId)
    ) {
      return {
        ok: false,
        error: toolError('not_found', 'This file was not found.'),
      };
    }

    const source = resolved.source;
    let result: {
      binary: boolean;
      encoding: string;
      content: string;
      truncated: boolean;
    };
    if (source.kind === 'workspace') {
      if (!isCanonicalUuid(file.localId))
        return {
          ok: false,
          error: toolError('not_found', 'This file was not found.'),
        };
      const response = await downloadCloudWorkspaceFile({
        userId: context.user.id,
        workspaceId: resolved.workspace.externalId,
        fileId: file.localId,
      });
      const bytes = await readBoundedDeliverableBytes(response, input.maxBytes);
      const decoded = decodeDeliverableUtf8(
        bytes.bytes,
        input.maxBytes,
        bytes.clippedAtReadBound,
      );
      result = {
        binary: decoded.binary,
        encoding: 'utf8',
        content: decoded.content ?? '',
        truncated: decoded.truncated,
      };
    } else {
      result = await getCoreFacade().readSessionFile(
        source.accountId,
        source.sessionId,
        {
          path: file.localId,
          limit: input.maxBytes + 4,
          encoding: 'utf8',
          key: source.key,
          wake: false,
        },
      );
    }
    if (result.binary || result.encoding !== 'utf8') {
      return {
        ok: false,
        error: toolError('failed_precondition', "This file isn't text."),
      };
    }

    const metadata = authorityReadMetadata(new Date());
    const bounded = boundCloudFileReadContent(result.content, input.maxBytes, {
      host: 'linux-managed',
      fileId: input.fileId,
      content: '',
      truncated: true,
      ...metadata,
    });
    return {
      ok: true,
      output: {
        host: 'linux-managed',
        fileId: input.fileId,
        content: bounded.content,
        truncated: result.truncated || bounded.truncated,
        ...metadata,
      },
      text: 'Read file content.',
    };
  } catch (error) {
    return {
      ok: false,
      error: mapCloudFileReadError(error, {
        notFound: TASK_NOT_FOUND,
        unavailable: FILES_UNAVAILABLE,
      }),
    };
  }
}

export const managedFileReadRoute: ManagedHostRoute<
  HostFileReadInput,
  HostFileReadResult
> = { managed: run };
