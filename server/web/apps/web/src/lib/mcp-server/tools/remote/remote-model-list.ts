import type { ConnectedHostRoute } from '../../host-tool';
import type {
  ConnectedHostModelListInput,
  ConnectedHostModelListOutput,
} from '../../host-wire/discovery-catalogs';
import {
  connectedHostModelListInputSchema,
  connectedHostModelListOutputSchema,
  projectConnectedHostModelList,
} from '../../host-wire/discovery-catalogs';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { fitReadPage, truncateReadText } from '../hosts/read-result-budget';
import { readDirectHost } from './direct-reads';
import { resolveProjectIdentity, remoteNotFound } from './projection';
import {
  boundModelDisplayText,
  MODEL_LIST_MAX_MODELS,
  modelTextFits,
  selectModelCatalog,
  type ExplicitModelProject,
  type ModelCatalogState,
} from './model-catalog-selection';
import { openDirectSession, requireActiveRemote } from './target';

const MAX_MODEL_LIST_TEXT_CHARACTERS = 8192;

function unavailable(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('unavailable', 'The model catalog could not be loaded.', {
      details: { reason: 'catalog_read_failed' },
    }),
  };
}

function tooLarge(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  };
}

export async function runConnectedHostModelList(
  input: ConnectedHostModelListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<ConnectedHostModelListOutput>> {
  try {
    const parsedInput = connectedHostModelListInputSchema.safeParse(input);
    if (!parsedInput.success) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The model list request is invalid.',
        ),
      };
    }
    const safeInput = parsedInput.data;
    let explicitProject: ExplicitModelProject | undefined;
    if (safeInput.projectId !== undefined) {
      const localWorkspaceId = await resolveProjectIdentity(
        context,
        remote,
        safeInput.projectId,
      );
      if (localWorkspaceId === null) return remoteNotFound();
      explicitProject = {
        projectId: safeInput.projectId,
        localWorkspaceId,
      };
    }

    const inactive = await requireActiveRemote(remote);
    if (inactive !== null) return inactive;
    // A connected host is reached directly (CAN-5986): the catalog is read
    // live from the computer's session snapshot, never from cached state.
    const direct = await readDirectHost(
      () => openDirectSession(remote),
      (session) =>
        session.client.query('session.snapshot', {
          includeChatSummaries: true,
        }),
      {
        timeoutMs: 25_000,
        mapReadFailure: (error) =>
          error.code === 'unavailable' ? unavailable().error : error,
      },
    );
    if (!direct.ok) return direct;
    const state: ModelCatalogState = direct.value;
    const repliedAt = new Date().toISOString();
    const metadata = {
      source: 'live',
      observationKind: 'desktop_rebuilt',
      observedAt: repliedAt,
      repliedAt,
    } as const;

    const selected = await selectModelCatalog({
      context,
      remote,
      state,
      host: safeInput.host,
      metadata,
      ...(explicitProject === undefined ? {} : { explicitProject }),
    });
    if (!selected.ok) return selected;
    const availableModels = selected.models;

    if (availableModels.length > MODEL_LIST_MAX_MODELS) return tooLarge();
    if (!availableModels.every(modelTextFits)) return tooLarge();
    const output = projectConnectedHostModelList(
      boundModelDisplayText(availableModels),
      safeInput.host,
    );
    const validated = connectedHostModelListOutputSchema.safeParse(output);
    if (!validated.success) return tooLarge();
    const fitted = fitReadPage(validated.data.items, (items) => ({
      structuredContent: {
        host: safeInput.host,
        items,
        source: 'cached',
      },
      text: truncateReadText(
        `Loaded ${items.length} available models.`,
        MAX_MODEL_LIST_TEXT_CHARACTERS,
      ),
    }));
    if (
      fitted === null ||
      fitted.items.length !== validated.data.items.length
    ) {
      // model_list has no cursor; do not claim a complete catalog after fitting
      // a partial result to the transport budget.
      return tooLarge();
    }
    return {
      ok: true,
      output: validated.data,
      text: `Loaded ${validated.data.items.length} available models.`,
    };
  } catch {
    const inactive = await requireActiveRemote(remote).catch(() => null);
    return inactive ?? unavailable();
  }
}

export const connectedModelListRoute: ConnectedHostRoute<
  ConnectedHostModelListInput,
  ConnectedHostModelListOutput
> = {
  connected: runConnectedHostModelList,
};
