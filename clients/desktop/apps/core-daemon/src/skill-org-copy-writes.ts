import { lstat, mkdir, rm } from 'node:fs/promises';
import * as path from 'node:path';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyDeadlineExceededError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import type { CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { daemonPrincipalFor } from './bundled-graph';
import { SKILL_HOST_PEER_GRANT } from './skill-host-channel';

/** CAN-9911 B' PR3c-2: unrouted organization skill copy writes (row 21). */
export interface SkillOrgCopyStore {
  getSkillsRootDir(): string;
  getSourceDir(sourceId: string): string;
  runSkillMutation<T>(work: () => Promise<T>): Promise<T>;
  writeFileAtomically(
    file: string,
    data: string,
    opts: { durable: true; encoding: 'utf8' },
  ): Promise<void>;
}

type OrgCopyHandlers = CanopyDispatcherInstructionHandlerMap<
  Pick<
    typeof CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS,
    'core.catalog.skill.orgCopy.write' | 'core.catalog.skill.orgCopy.remove'
  >
>;

function refused(
  kind: 'invalid_argument' | 'permission_denied' | 'unavailable' | 'internal',
  code?: 'core.catalog.skillInvalid' | 'core.catalog.skillSaveFailed',
  cause?: unknown,
  unknown?: boolean,
): CanopyOperationError {
  const message = unknown
    ? 'The organization skill copy outcome is unknown.'
    : 'The organization skill copy was not changed.';
  return new CanopyOperationError(
    { kind, ...(code && { code }), message, retry: { kind: 'never' } },
    cause,
  );
}

function assertPeer(context: CanopyHandlerContext): void {
  if (
    daemonPrincipalFor(context) !== 'owning-core' ||
    context.caller.interfaceKind !== 'desktop' ||
    !context.caller.grants.includes(SKILL_HOST_PEER_GRANT)
  )
    throw refused('permission_denied');
}

async function notDirectory(target: string): Promise<boolean> {
  try {
    return !(await lstat(target)).isDirectory();
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return false;
    throw error;
  }
}

async function orgCopyDir(
  store: SkillOrgCopyStore,
  { organizationId, skillName }: { organizationId: string; skillName: string },
): Promise<string> {
  const root = path.resolve(store.getSkillsRootDir());
  const source = path.resolve(store.getSourceDir(`org:${organizationId}`));
  const dir = path.resolve(source, skillName);
  if (path.dirname(source) !== root || path.dirname(dir) !== source)
    throw refused('invalid_argument', 'core.catalog.skillInvalid');
  for (const step of [root, source, dir])
    if (await notDirectory(step))
      throw refused('invalid_argument', 'core.catalog.skillInvalid');
  return dir;
}

/** Synchronous commit boundary immediately before the first fs mutation. */
function commit(context: CanopyHandlerContext): void {
  if (context.signal.aborted) throw canopyCancelledError();
  if (Date.parse(context.metadata.deadlineAt ?? '') <= Date.now())
    throw canopyDeadlineExceededError();
  context.markDispatched?.();
}

async function mutate(
  store: SkillOrgCopyStore,
  work: () => Promise<void>,
): Promise<Record<never, never>> {
  try {
    await store.runSkillMutation(work);
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (isStorageOutcomeUnknownError(error))
      throw refused('unavailable', 'core.catalog.skillSaveFailed', error, true);
    throw refused('internal', 'core.catalog.skillSaveFailed', error);
  }
  return {};
}

/** Uncalled until PR3c wires it; the caller binds the skill store first. */
export function createSkillOrgCopyHandlers(
  store: SkillOrgCopyStore,
): OrgCopyHandlers {
  return {
    'core.catalog.skill.orgCopy.write': (params, context) => {
      assertPeer(context);
      return mutate(store, async () => {
        const dir = await orgCopyDir(store, params);
        commit(context);
        await mkdir(dir, { recursive: true });
        await store.writeFileAtomically(
          path.join(dir, 'SKILL.md'),
          params.rawSkill,
          { durable: true, encoding: 'utf8' },
        );
      });
    },
    'core.catalog.skill.orgCopy.remove': (params, context) => {
      assertPeer(context);
      return mutate(store, async () => {
        const dir = await orgCopyDir(store, params);
        commit(context);
        await rm(dir, { recursive: true, force: true });
      });
    },
  };
}
