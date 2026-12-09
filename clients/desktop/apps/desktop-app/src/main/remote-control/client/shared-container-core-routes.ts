import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { REMOTE_DESKTOP_CORE_OPERATIONS } from '../remote-protocol';

interface SharedContainerCoreRoute {
  operation: keyof typeof REMOTE_DESKTOP_CORE_OPERATIONS;
  /** The operation's params, from the channel's request. */
  params: (args: readonly unknown[]) => Record<string, unknown>;
  /** The channel's reply, from the operation's result. */
  reply: (result: unknown) => unknown;
}

/** The named fields of a request; nothing else reaches the host. */
function pick(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (typeof value !== 'object' || value === null) return picked;
  for (const key of keys) {
    const field: unknown = Reflect.get(value, key);
    if (field !== undefined) picked[key] = field;
  }
  return picked;
}

const same = (result: unknown): unknown => result;

/**
 * A paired window's shared-container channels a host serves as core
 * operations (CAN-8398 2a, CAN-6501 PR 8). Each reply is what the host's
 * channel projects from the same operation.
 */
export const SHARED_CONTAINER_CORE_ROUTES: ReadonlyMap<
  string,
  SharedContainerCoreRoute
> = new Map<string, SharedContainerCoreRoute>([
  [
    IPC_CHANNELS.sharedContainersPreview,
    {
      operation: 'core.publication.preview.get',
      params: (args) =>
        pick(args[0], [
          'projectId',
          'worktreeId',
          'organizationId',
          'containerType',
          'audience',
        ]),
      reply: same,
    },
  ],
  [
    IPC_CHANNELS.sharedContainersSaveFileScope,
    {
      operation: 'core.publication.fileScope.update',
      params: (args) => ({
        ...pick(args[0], [
          'projectId',
          'worktreeId',
          'includedPaths',
          'excludedPaths',
          'legacyAllowlist',
          'includedNoteIds',
          'excludedNoteIds',
          'includedPromptIds',
          'excludedPromptIds',
          'runSharingEnabled',
          'runSharingDisabled',
          'includedRunScripts',
          'excludedRunScripts',
        ]),
        preferredLayout:
          pick(args[0], ['preferredLayout']).preferredLayout ?? 'keep',
      }),
      reply: same,
    },
  ],
  [
    IPC_CHANNELS.sharedContainersListAccepted,
    {
      operation: 'core.sharedContainer.acceptance.list',
      params: () => ({}),
      reply: same,
    },
  ],
  [
    IPC_CHANNELS.sharedContainersReadForkProvenance,
    {
      operation: 'core.sharedContainer.forkProvenance.get',
      params: (args) => pick(args[0], ['projectId', 'worktreeId']),
      reply: (result) => {
        const provenance: unknown =
          typeof result === 'object' && result !== null
            ? Reflect.get(result, 'provenance')
            : null;
        return provenance ?? null;
      },
    },
  ],
]);
