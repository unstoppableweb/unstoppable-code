import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { getGitHubCloudConnection } from '@/lib/github/cloud-connection';
import { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { isCanonicalGitHubId } from '@/lib/github/cloud-connection-contracts';
import { listGitHubCloudRepositories } from '@/lib/github/cloud-repository-listing';
import {
  GITHUB_CLOUD_REPOSITORY_MAX_CURSOR,
  GITHUB_CLOUD_REPOSITORY_PAGE_SIZE,
  GITHUB_CLOUD_REPOSITORY_SCAN_MAX_PAGES,
} from '@/lib/github/cloud-repository-listing-contracts';
import { type ToolServiceOutcome } from '../../define-tool';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import {
  TOOL_RESULT_MAX_BYTES,
  toolError,
  type ToolError,
} from '../../tool-errors';
import { mintCloudEntityIds } from '../../cloud-entity-identities';
import type { ServerAuthorizedToolContext } from '../../types';
import { authorityReadMetadata, cloudSafeName } from './common';

const REPOSITORY_QUERY_MAX_LENGTH = 100;
const INSTALLATION_LOGIN_MAX_LENGTH = 80;
const REPOSITORY_FULL_NAME_MAX_LENGTH = 160;
const REPOSITORY_OWNER_MAX_LENGTH = 80;
const REPOSITORY_NAME_MAX_LENGTH = 100;
const REPOSITORY_BRANCH_MAX_LENGTH = 100;
const REPOSITORY_DESCRIPTION_MAX_LENGTH = 500;
const MAX_INSTALLATION_ROWS = 100;
const INVALID_CURSOR_MESSAGE = 'This cursor is invalid or has expired.';
const CAPABILITY_MISSING_MESSAGE =
  'No active GitHub installation is available for repositories.';
const NOT_FOUND_MESSAGE = 'This GitHub installation was not found.';
const UNAVAILABLE_MESSAGE = 'GitHub repositories could not be loaded.';

const inputSchema = z.strictObject({
  installationTargetId: z.uuid().optional(),
  query: z.string().max(REPOSITORY_QUERY_MAX_LENGTH).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(),
});

const installationSchema = z.strictObject({
  installationTargetId: z.uuid(),
  accountLogin: z.string().min(1).max(INSTALLATION_LOGIN_MAX_LENGTH),
  accountType: z.enum(['User', 'Organization']),
  repositorySelection: z.enum(['all', 'selected']),
});

const repositorySchema = z.strictObject({
  repositoryId: z.uuid(),
  fullName: z.string().min(1).max(REPOSITORY_FULL_NAME_MAX_LENGTH),
  ownerLogin: z.string().min(1).max(REPOSITORY_OWNER_MAX_LENGTH),
  name: z.string().min(1).max(REPOSITORY_NAME_MAX_LENGTH),
  private: z.boolean(),
  archived: z.boolean(),
  defaultBranch: z.string().max(REPOSITORY_BRANCH_MAX_LENGTH).nullable(),
  description: z.string().max(REPOSITORY_DESCRIPTION_MAX_LENGTH).nullable(),
  updatedAt: z.iso.datetime().nullable(),
});

const outputSchema = z.strictObject({
  installations: z.array(installationSchema).max(MAX_INSTALLATION_ROWS),
  selectedInstallationTargetId: z.uuid().nullable(),
  items: z.array(repositorySchema).max(100),
  nextCursor: z.uuid().nullable(),
  source: z.literal('live'),
  observationKind: z.literal('authority'),
  observedAt: z.iso.datetime(),
  repliedAt: z.null(),
});

const cursorPayloadSchema = z.strictObject({
  installationId: z.string().refine(isCanonicalGitHubId),
  upstreamCursor: z
    .number()
    .int()
    .min(1)
    .max(GITHUB_CLOUD_REPOSITORY_MAX_CURSOR),
  offset: z
    .number()
    .int()
    .min(0)
    .max(
      GITHUB_CLOUD_REPOSITORY_PAGE_SIZE *
        GITHUB_CLOUD_REPOSITORY_SCAN_MAX_PAGES -
        1,
    ),
});

export type CloudRepositoryListInput = z.infer<typeof inputSchema>;
export type CloudRepositoryListOutput = z.infer<typeof outputSchema>;
type RepositoryPageCursor = z.infer<typeof cursorPayloadSchema>;

export type CloudRepositoryListResultSizer = (
  output: CloudRepositoryListOutput,
  text: string,
) => number;

function normalizedQuery(query: string | undefined): string {
  return query?.trim().toLowerCase() ?? '';
}

function unavailableError(): ToolError {
  return toolError('unavailable', UNAVAILABLE_MESSAGE);
}

function repositoryReadError(error: unknown): ToolError {
  if (error instanceof GitHubCloudConnectionError) {
    switch (error.code) {
      case 'github-cloud-disconnected':
      case 'github-cloud-needs-reauth':
      case 'github-cloud-needs-install':
        return toolError('capability_missing', CAPABILITY_MISSING_MESSAGE);
      case 'github-cloud-installation-not-visible':
        return toolError('not_found', NOT_FOUND_MESSAGE);
      case 'github-rate-limited':
        return toolError(
          'rate_limited',
          'GitHub rate limit reached. Try again later.',
        );
      case 'github-unavailable':
      case 'github-cloud-adoption-pending':
      case 'github-cloud-state-invalid':
      case 'github-cloud-operation-superseded':
        return unavailableError();
    }
  }
  return unavailableError();
}

function activeTargets(
  connection: Awaited<ReturnType<typeof getGitHubCloudConnection>>,
) {
  if (connection.state !== 'ACTIVE') return [];
  return connection.targets.filter(
    (target) =>
      target.state === 'ACTIVE' &&
      z.uuid().safeParse(target.id).success &&
      isCanonicalGitHubId(target.installationId),
  );
}

function displayInstallations(
  targets: ReturnType<typeof activeTargets>,
  selectedInstallationTargetId?: string,
): CloudRepositoryListOutput['installations'] {
  const visibleTargets = targets.slice(0, MAX_INSTALLATION_ROWS);
  if (
    selectedInstallationTargetId !== undefined &&
    !visibleTargets.some((target) => target.id === selectedInstallationTargetId)
  ) {
    const selectedTarget = targets.find(
      (target) => target.id === selectedInstallationTargetId,
    );
    if (selectedTarget !== undefined) {
      visibleTargets.splice(MAX_INSTALLATION_ROWS - 1, 1, selectedTarget);
    }
  }
  return visibleTargets
    .filter((target) => target !== undefined)
    .map((target) => ({
      installationTargetId: target.id,
      accountLogin: cloudSafeName(
        target.accountLogin,
        'Unknown account',
        INSTALLATION_LOGIN_MAX_LENGTH,
      ),
      accountType: target.accountType,
      repositorySelection: target.repositorySelection,
    }));
}

function safeUpdatedAt(value: string | null): string | null {
  if (value === null || Number.isNaN(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function emptyOutput(
  installations: CloudRepositoryListOutput['installations'],
  selectedInstallationTargetId: string | null,
): CloudRepositoryListOutput {
  return {
    installations,
    selectedInstallationTargetId,
    items: [],
    nextCursor: null,
    ...authorityReadMetadata(new Date()),
  };
}

function invalidCursor(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('invalid_argument', INVALID_CURSOR_MESSAGE),
  };
}

function encodedSuccessBytes(
  output: CloudRepositoryListOutput,
  text: string,
): number {
  return Buffer.byteLength(
    JSON.stringify({
      content: [{ type: 'text', text: text.slice(0, 8192) }],
      structuredContent: output,
      isError: false,
    }),
    'utf8',
  );
}

/** Shared managed repository-listing behavior for the legacy and unified tools. */
export async function runCloudRepositoryList(
  input: CloudRepositoryListInput,
  context: ServerAuthorizedToolContext,
  resultSizer: CloudRepositoryListResultSizer = encodedSuccessBytes,
): Promise<ToolServiceOutcome<CloudRepositoryListOutput>> {
  try {
    const connection = await getGitHubCloudConnection(context.user.id);
    const targets = activeTargets(connection);

    if (targets.length === 0) {
      return {
        ok: false,
        error: toolError('capability_missing', CAPABILITY_MISSING_MESSAGE),
      };
    }

    if (input.installationTargetId === undefined && targets.length > 1) {
      if (input.cursor !== undefined) return invalidCursor();
      const installations = displayInstallations(targets);
      const output = emptyOutput(installations, null);
      return {
        ok: true,
        output,
        text: `Found ${installations.length} GitHub installations. Select one to list repositories.`,
      };
    }

    const target =
      input.installationTargetId === undefined
        ? targets[0]
        : targets.find(
            (candidate) => candidate.id === input.installationTargetId,
          );
    if (target === undefined) {
      return {
        ok: false,
        error: toolError('not_found', NOT_FOUND_MESSAGE),
      };
    }

    const installations = displayInstallations(targets, target.id);

    const query = normalizedQuery(input.query);
    const binding = {
      installationTargetId: target.id,
      query,
    };
    let cursorPosition: RepositoryPageCursor = {
      installationId: target.installationId,
      upstreamCursor: 1,
      offset: 0,
    };
    if (input.cursor !== undefined) {
      const cursor = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'repository_list',
          cursor: input.cursor,
          binding,
        }),
      );
      if (
        !cursor.success ||
        cursor.data.installationId !== target.installationId
      ) {
        return invalidCursor();
      }
      cursorPosition = cursor.data;
    }

    const servicePage = await listGitHubCloudRepositories(context.user.id, {
      installationId: target.installationId,
      cursor: cursorPosition.upstreamCursor,
      query,
    });
    const observedAt = new Date();
    if (
      cursorPosition.offset > servicePage.repositories.length ||
      (cursorPosition.offset > 0 &&
        cursorPosition.offset === servicePage.repositories.length)
    ) {
      return invalidCursor();
    }

    const remaining = servicePage.repositories.slice(cursorPosition.offset);
    const pageRepositories = remaining.slice(0, input.limit);

    const repositoryIds = await mintCloudEntityIds(context, {
      entityKind: 'REPOSITORY',
      parentNamespace: target.id,
      localIds: pageRepositories.map((repository) => repository.providerRepoId),
    });
    const candidates: CloudRepositoryListOutput['items'] = [];
    for (const repository of pageRepositories) {
      const repositoryId = repositoryIds.get(repository.providerRepoId);
      if (
        repositoryId === undefined ||
        !z.uuid().safeParse(repositoryId).success
      ) {
        return { ok: false, error: unavailableError() };
      }
      candidates.push({
        repositoryId,
        fullName: cloudSafeName(
          repository.fullName,
          'Unknown repository',
          REPOSITORY_FULL_NAME_MAX_LENGTH,
        ),
        ownerLogin: cloudSafeName(
          repository.ownerLogin,
          'Unknown owner',
          REPOSITORY_OWNER_MAX_LENGTH,
        ),
        name: cloudSafeName(
          repository.name,
          'Unknown repository',
          REPOSITORY_NAME_MAX_LENGTH,
        ),
        private: repository.private,
        archived: repository.archived,
        defaultBranch:
          repository.defaultBranch === null
            ? null
            : cloudSafeName(
                repository.defaultBranch,
                '',
                REPOSITORY_BRANCH_MAX_LENGTH,
              ),
        description:
          repository.description === null
            ? null
            : cloudSafeName(
                repository.description,
                '',
                REPOSITORY_DESCRIPTION_MAX_LENGTH,
              ),
        updatedAt: safeUpdatedAt(repository.updatedAt),
      });
    }

    const selectedAccountLogin =
      installations.find(
        (installation) => installation.installationTargetId === target.id,
      )?.accountLogin ?? 'Unknown account';
    const items: CloudRepositoryListOutput['items'] = [];
    const textFor = (count: number): string =>
      `Loaded ${count} repositories from ${selectedAccountLogin}.`;
    const placeholderCursor = '00000000-0000-4000-8000-000000000000';
    for (const candidate of candidates) {
      const tentativeItems = [...items, candidate];
      const consumed = tentativeItems.length;
      const hasMore =
        cursorPosition.offset + consumed < servicePage.repositories.length ||
        servicePage.nextCursor !== null;
      const tentativeOutput: CloudRepositoryListOutput = {
        installations,
        selectedInstallationTargetId: target.id,
        items: tentativeItems,
        nextCursor: hasMore ? placeholderCursor : null,
        ...authorityReadMetadata(observedAt),
      };
      if (
        resultSizer(tentativeOutput, textFor(consumed)) > TOOL_RESULT_MAX_BYTES
      ) {
        break;
      }
      items.push(candidate);
    }
    if (items.length === 0 && candidates.length > 0) {
      return { ok: false, error: unavailableError() };
    }

    const consumed = items.length;
    const hasMoreInServicePage =
      cursorPosition.offset + consumed < servicePage.repositories.length;
    let nextCursor: string | null = null;
    if (hasMoreInServicePage) {
      nextCursor = await createToolCursor(context, {
        toolName: 'repository_list',
        binding,
        payload: {
          installationId: target.installationId,
          upstreamCursor: cursorPosition.upstreamCursor,
          offset: cursorPosition.offset + consumed,
        },
      });
    } else if (servicePage.nextCursor !== null) {
      const nextPosition = cursorPayloadSchema.safeParse({
        installationId: target.installationId,
        upstreamCursor: servicePage.nextCursor,
        offset: 0,
      });
      if (!nextPosition.success)
        return { ok: false, error: unavailableError() };
      nextCursor = await createToolCursor(context, {
        toolName: 'repository_list',
        binding,
        payload: nextPosition.data,
      });
    }

    const output: CloudRepositoryListOutput = {
      installations,
      selectedInstallationTargetId: target.id,
      items,
      nextCursor,
      ...authorityReadMetadata(observedAt),
    };
    if (resultSizer(output, textFor(items.length)) > TOOL_RESULT_MAX_BYTES) {
      return { ok: false, error: unavailableError() };
    }
    return {
      ok: true,
      output,
      text: textFor(items.length),
    };
  } catch (error) {
    return { ok: false, error: repositoryReadError(error) };
  }
}

export { inputSchema, outputSchema };
