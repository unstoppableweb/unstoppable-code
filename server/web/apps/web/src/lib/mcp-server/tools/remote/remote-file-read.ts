import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostFileReadInput,
  HostFileReadResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import { fileReadResultSchema } from '@canopy/protocol/portable-tasks';
import type { RemoteControlFilePreview } from '@canopy/protocol/remote-control/shell';
import type { ToolServiceOutcome } from '../../define-tool';
import { resolveRemoteEntity } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, TOOL_RESULT_MAX_BYTES } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  desktopRpcMetadata,
  remoteControlReadFailure,
  remoteHostReads,
  requireActiveRemote,
} from './target';
import { remoteNotFound } from './projection';

const localIdentityStringSchema = z
  .string()
  .min(1)
  .refine((value) => Array.from(value).length <= 2048);
const fileNamespaceSchema = z.tuple([
  z.literal('file'),
  localIdentityStringSchema,
  localIdentityStringSchema,
  localIdentityStringSchema,
]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const SUCCESS_TEXT = 'Read file content.';

type PortableFileReadResult = z.infer<typeof fileReadResultSchema>;

type RemoteFileReadInput = HostFileReadInput;

type RemoteFileReadProjection<Output extends Record<string, unknown>> = {
  readonly project: (result: PortableFileReadResult) => Output;
  readonly preResolved: ResolvedRemote;
  readonly successText?: string;
};

function isSafeRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 1024 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !/^[A-Za-z]:/u.test(value) &&
    !CONTROL_CHARACTERS.test(value) &&
    value
      .split('/')
      .every(
        (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
      )
  );
}

function sourceTimestamp(preview: RemoteControlFilePreview): string | null {
  if (typeof preview.modifiedAt !== 'string') return null;
  const timestamp = Date.parse(preview.modifiedAt);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function successResultBytes(output: Record<string, unknown>): number {
  return Buffer.byteLength(
    JSON.stringify({
      content: [{ type: 'text', text: SUCCESS_TEXT }],
      structuredContent: output,
      isError: false,
    }),
    'utf8',
  );
}

function boundedOutput<Output extends Record<string, unknown>>(
  input: {
    fileId: string;
    preview: RemoteControlFilePreview;
    maxBytes: number;
    repliedAt: Date;
  },
  project: (result: PortableFileReadResult) => Output,
): Output {
  let prefix = '';
  let prefixBytes = 0;
  for (const character of input.preview.content) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (prefixBytes + characterBytes > input.maxBytes) break;
    prefix += character;
    prefixBytes += characterBytes;
  }
  const prefixWasTruncated = prefix !== input.preview.content;
  const codePoints = Array.from(prefix);
  const metadata = desktopRpcMetadata(
    sourceTimestamp(input.preview),
    input.repliedAt,
  );

  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const content = codePoints.slice(0, middle).join('');
    const output: PortableFileReadResult = {
      fileId: input.fileId,
      content,
      truncated:
        input.preview.truncated ||
        prefixWasTruncated ||
        middle < codePoints.length,
      ...metadata,
    };
    if (successResultBytes(project(output)) <= TOOL_RESULT_MAX_BYTES)
      low = middle;
    else high = middle - 1;
  }

  const content = codePoints.slice(0, low).join('');
  const output: PortableFileReadResult = {
    fileId: input.fileId,
    content,
    truncated:
      input.preview.truncated || prefixWasTruncated || low < codePoints.length,
    ...metadata,
  };
  return project(output);
}

/** Reads files within an authorized connected scope. */
async function runConnectedFileRead<Output extends Record<string, unknown>>(
  input: RemoteFileReadInput,
  context: ServerAuthorizedToolContext,
  projection: RemoteFileReadProjection<Output>,
): Promise<ToolServiceOutcome<Output>> {
  try {
    if (projection.preResolved === undefined) return remoteNotFound();
    const resolved = await resolveConnectedContentTarget(
      context,
      input,
      projection.preResolved,
    );
    if (!resolved.ok) return resolved;
    const target = resolved.target;
    const identity = await resolveRemoteEntity(context, target.remote, {
      entityKind: 'FILE',
      externalId: input.fileId,
    });
    if (identity === null) return remoteNotFound();

    let rawNamespace: unknown;
    try {
      rawNamespace = JSON.parse(identity.parentNamespace);
    } catch {
      return remoteNotFound();
    }
    const namespace = fileNamespaceSchema.safeParse(rawNamespace);
    if (
      !namespace.success ||
      JSON.stringify(namespace.data) !== identity.parentNamespace
    ) {
      return remoteNotFound();
    }
    const [, localWorkspaceId, localWorktreeId, fileRootLocalId] =
      namespace.data;
    if (
      localWorkspaceId !== target.localWorkspaceId ||
      (target.localWorktreeId !== null &&
        target.localWorktreeId !== localWorktreeId)
    ) {
      return remoteNotFound();
    }
    if (identity.localId === '.') {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'Choose a file instead of the project root.',
        ),
      };
    }
    if (!isSafeRelativePath(identity.localId)) return remoteNotFound();

    const inactive = await requireActiveRemote(target.remote);
    if (inactive !== null) return inactive;
    const hostReads = await remoteHostReads(target.remote);
    if (!hostReads.ok) return hostReads;
    const result = await hostReads.reads.filePreview({
      projectId: localWorkspaceId,
      worktreeId: localWorktreeId,
      fileRootLocalId,
      relativePath: identity.localId,
    });
    if (!result.ok) {
      if (result.reason === 'directory') {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The selected file ID identifies a directory.',
          ),
        };
      }
      if (result.reason === 'unsupported_content') {
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            "This file isn't readable text or exceeds the supported size.",
          ),
        };
      }
      return await remoteControlReadFailure(target.remote, result.status);
    }

    const output = boundedOutput(
      {
        fileId: input.fileId,
        preview: result.preview,
        maxBytes: input.maxBytes,
        repliedAt: new Date(),
      },
      projection.project,
    );
    return {
      ok: true,
      output,
      text: projection.successText ?? SUCCESS_TEXT,
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'File content could not be loaded.'),
    };
  }
}

export const connectedFileReadRoute: ConnectedHostRoute<
  HostFileReadInput,
  HostFileReadResult
> = {
  connected: (input, context, remote) =>
    runConnectedFileRead(input, context, {
      preResolved: remote,
      project: (page) => ({
        ...page,
        host: input.host,
        ...projectContentMetadata(page),
      }),
    }),
};
