import { z } from 'zod';
import { remotePageSchema } from '@canopy/protocol/portable-tasks';
import type { ToolServiceOutcome, ToolSpec } from '../../define-tool';
import type { ServerAuthorizedToolContext } from '../../types';
import { listRoutedRemotes } from '../../remotes/hosted-routing';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError } from '../../tool-errors';
import { remoteRegistryReadMetadata, remoteSummary } from './common';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 50;

const inputSchema = z.strictObject({
  limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.uuid().optional(),
});

/** Shared policy-bound registry pagination; selectors never become public IDs. */
export async function runConnectedHostList<Item, Projected>(
  input: z.infer<typeof inputSchema>,
  context: ServerAuthorizedToolContext,
  route: {
    toolName: string;
    load: () => Promise<readonly Item[]>;
    key: (item: Item) => string;
    project: (item: Item) => Projected;
    bindingKey: string;
    positionKey: string;
    positionValue: z.ZodType<string>;
  },
): Promise<
  ToolServiceOutcome<{ items: Projected[]; nextCursor: string | null }>
> {
  try {
    const items = await route.load();
    const binding = { [route.bindingKey]: items.map(route.key) };
    let offset = 0;
    if (input.cursor !== undefined) {
      const position = z
        .strictObject({ [route.positionKey]: route.positionValue })
        .safeParse(
          await readToolCursor(context, {
            toolName: route.toolName,
            cursor: input.cursor,
            binding,
          }),
        );
      const after = position.success
        ? position.data[route.positionKey]
        : undefined;
      const index =
        after === undefined
          ? -1
          : items.findIndex((item) => route.key(item) === after);
      if (index < 0) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      }
      offset = index + 1;
    }
    const page = items.slice(offset, offset + input.limit);
    const last = page.at(-1);
    const nextCursor =
      offset + page.length < items.length && last !== undefined
        ? await createToolCursor(context, {
            toolName: route.toolName,
            binding,
            payload: { [route.positionKey]: route.key(last) },
          })
        : null;
    return {
      ok: true,
      output: { items: page.map(route.project), nextCursor },
      text: 'Hosts loaded.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Your hosts could not be loaded.'),
    };
  }
}

/**
 * Lists the eligible paired desktops selected by this connection's policy:
 * computers paired for agents (online from fresh relay presence) and, while
 * Portal is on, Portal-paired desktops that are not.
 */
export const remoteListInternalHandler = {
  input: inputSchema,
  output: remotePageSchema,
  run: async (input, context) => {
    const outcome = await runConnectedHostList(input, context, {
      toolName: 'host_list',
      load: () => listRoutedRemotes(context),
      key: (remote) => remote.remoteId,
      project: (remote) => remoteSummary(context, remote),
      bindingKey: 'remoteIds',
      positionKey: 'afterRemoteId',
      positionValue: z.uuid(),
    });
    if (!outcome.ok) return outcome;
    return {
      ...outcome,
      output: { ...outcome.output, ...remoteRegistryReadMetadata() },
    };
  },
} satisfies Pick<
  ToolSpec<z.infer<typeof inputSchema>, z.infer<typeof remotePageSchema>>,
  'input' | 'output' | 'run'
>;
