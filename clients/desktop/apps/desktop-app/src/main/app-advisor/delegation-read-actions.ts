import type {
  AppAdvisorActionResponse,
  AppAdvisorJson,
} from '@canopy/desktop-shared/types';
import type * as DelegationService from '../agents/delegation/service';
import {
  readDelegationRootsInDaemon,
  readDelegationTranscriptPageInDaemon,
  readDelegationTreeInDaemon,
} from '../canopy-runtime/daemon-delegation-route';
import { validateId } from '../lib/validation';
import type { DelegationReadAction } from './delegation-read-action';

function json(value: unknown): AppAdvisorJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(json);
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, AppAdvisorJson> = {};
    for (const [key, item] of Object.entries(value))
      if (item !== undefined) result[key] = json(item);
    return result;
  }
  throw new Error('Invalid delegation projection');
}
function mainReads(): Promise<typeof DelegationService> {
  return import('../agents/delegation/service');
}
export async function dispatchDelegationReadAction(
  action: DelegationReadAction,
): Promise<Omit<AppAdvisorActionResponse, 'requestId'>> {
  try {
    validateId(action.projectId, 'projectId');
    validateId(action.worktreeId, 'worktreeId');
    if ('chatId' in action) validateId(action.chatId, 'chatId');
    if ('delegationId' in action)
      validateId(action.delegationId, 'delegationId');
  } catch {
    return {
      ok: false,
      error: { code: 'invalid_target', message: 'Invalid delegation target.' },
    };
  }
  try {
    switch (action.type) {
      case 'delegation.tree': {
        const target = {
          projectId: action.projectId,
          worktreeId: action.worktreeId,
          chatId: action.chatId,
        };
        const tree = await readDelegationTreeInDaemon(target, async () => ({
          ok: true,
          entries: await (
            await mainReads()
          ).readManagedDelegationTreeForUser(target),
        }));
        if (!tree.ok) throw new Error(tree.error);
        return { ok: true, result: json(tree.entries) };
      }
      case 'delegation.roots': {
        const scope = {
          projectId: action.projectId,
          worktreeId: action.worktreeId,
        };
        return {
          ok: true,
          result: json(
            await readDelegationRootsInDaemon(scope, async () =>
              (await mainReads()).readManagedDelegationRootsForUser(scope),
            ),
          ),
        };
      }
      case 'delegation.transcript': {
        const request = {
          projectId: action.projectId,
          worktreeId: action.worktreeId,
          chatId: action.chatId,
          delegationId: action.delegationId,
          ...(action.beforeSequence === undefined
            ? {}
            : { beforeSequence: action.beforeSequence }),
          ...(action.limit === undefined ? {} : { limit: action.limit }),
          ...(action.runGeneration === undefined
            ? {}
            : { runGeneration: action.runGeneration }),
        };
        const result = await readDelegationTranscriptPageInDaemon(
          request,
          async () =>
            (await mainReads()).readManagedDelegationTranscriptForUser(request),
        );
        return result.ok
          ? { ok: true, result: json(result) }
          : {
              ok: false,
              error: { code: 'invalid_target', message: result.error },
            };
      }
      case 'delegation.read_changes': {
        if (!/^[a-f0-9]{40,64}$/.test(action.revision))
          return {
            ok: false,
            error: {
              code: 'invalid_target',
              message: 'Invalid starting revision.',
            },
          };
        const changes = await (
          await mainReads()
        )
          .readManagedDelegationChangesForUser(
            { projectId: action.projectId, worktreeId: action.worktreeId },
            action.delegationId,
            action.revision,
            AbortSignal.timeout(30_000),
          )
          .catch(() => null);
        if (!changes)
          return {
            ok: false,
            error: {
              code: 'execution_failed',
              message: "Couldn't read the delegate's changes.",
            },
          };
        return {
          ok: true,
          result: json({
            files: changes.files.map((file) => ({
              path: file.path,
              change: file.change,
              ...(file.diff === undefined ? {} : { diff: file.diff }),
              ...(file.diffTruncated ? { diffTruncated: true } : {}),
            })),
            ...(changes.omittedFiles
              ? { omittedFiles: changes.omittedFiles }
              : {}),
          }),
        };
      }
      case 'delegation.worktree_summary': {
        if (!/^[a-f0-9]{40,64}$/.test(action.revision))
          return {
            ok: false,
            error: {
              code: 'invalid_target',
              message: 'Invalid starting revision.',
            },
          };
        return {
          ok: true,
          result: json(
            await (
              await mainReads()
            ).readManagedDelegationWorktreeSummaryForUser(
              { projectId: action.projectId, worktreeId: action.worktreeId },
              action.delegationId,
              action.revision,
              AbortSignal.timeout(30_000),
            ),
          ),
        };
      }
    }
  } catch {
    return {
      ok: false,
      error: {
        code: 'execution_failed',
        message: "Couldn't read the delegation.",
      },
    };
  }
}
