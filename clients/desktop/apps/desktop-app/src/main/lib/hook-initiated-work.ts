import {
  HookFiring,
  type HookFiringHost,
  type HookProjectOwner,
} from '@canopy/core-runtime/node/initiated-work/hook-firing';
import type { InitiatedWorkEngine } from '@canopy/core-runtime/node/initiated-work/engine';
import type { HookDescriptor } from '@canopy/desktop-shared/types';
import type { BrowserWindow } from 'electron';
import {
  getActiveDesktopRuntime,
  getActiveDesktopRuntimeIfAccepting,
} from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type {
  DesktopHookChatClaims,
  DesktopHookQueue,
} from '../canopy-runtime/daemon-hook-queue-route';
import { assertNotSplitLocked } from '../services/split-lock-service';
import type { RunHookOptions } from './hook-runner';
import { resolveProjectSavedOwner } from './project-owner';
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';
import { assertWorkspaceTargetRuntimeStartAllowed } from './workspace-target-exclusion';

export type { HookProjectOwner };

export interface DaemonHookRunHost {
  readonly getWindow: () => BrowserWindow | null;
  readonly events: (
    projectId: string,
    worktreeId: string,
  ) => Pick<RunHookOptions, 'onStarted' | 'onOutput' | 'onComplete'>;
}

let daemonHookRunHost: DaemonHookRunHost = {
  getWindow: () => null,
  events: () => ({}),
};

export function setDaemonHookRunHost(host: DaemonHookRunHost): void {
  daemonHookRunHost = host;
}

export function getDaemonHookRunHost(): DaemonHookRunHost {
  return daemonHookRunHost;
}

export type HookIdentity = Pick<
  HookDescriptor,
  'hookKey' | 'triggerName' | 'target' | 'repoId'
>;

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

export async function readPausedHookKeys(
  projectId: string,
  worktreeId: string,
): Promise<ReadonlySet<string>> {
  return (await readWorktreePause(projectId, worktreeId)) ?? new Set();
}

export async function readWorktreePause(
  projectId: string,
  worktreeId: string,
): Promise<ReadonlySet<string> | null> {
  const list = await readWorkspaceWorktreesDetailed(projectId);
  const worktree = list.worktrees.find(
    (candidate) => candidate.uuid === worktreeId,
  );
  if (
    list.authority === 'unreadable' ||
    (list.authority === 'partial' && worktree === undefined)
  )
    throw list.unserved ?? new Error('The worktree list could not be read.');
  if (!worktree) return null;
  const paused: unknown = worktree.pausedHookKeys;
  if (paused === undefined || paused === null) return new Set();
  if (!isStringList(paused))
    throw new Error("The worktree's paused hooks could not be read.");
  return new Set(paused);
}

export async function resolveHookProjectOwner(
  projectId: string,
  worktreeId: string,
): Promise<HookProjectOwner> {
  const owner = await resolveProjectSavedOwner({ projectId, worktreeId });
  return owner.kind === 'none' ? { kind: 'personal' } : owner;
}

const DESKTOP_HOOK_FIRING_HOST: HookFiringHost = {
  pausedHookKeys: readPausedHookKeys,
  assertNotSplitLocked: (projectId, worktreeId): void => {
    assertNotSplitLocked(projectId, worktreeId, 'running a hook');
  },
  assertStartAllowed: assertWorkspaceTargetRuntimeStartAllowed,
  projectOwner: resolveHookProjectOwner,
  localAuthorityId: LOCAL_DESKTOP_AUTHORITY_ID,
};

const hookFirings = new WeakMap<InitiatedWorkEngine, HookFiring>();

function hookFiringFor(engine: InitiatedWorkEngine): HookFiring {
  let firing = hookFirings.get(engine);
  if (!firing) {
    firing = new HookFiring({ engine, host: DESKTOP_HOOK_FIRING_HOST });
    hookFirings.set(engine, firing);
  }
  return firing;
}

export function getHookFiring(): HookFiring {
  return hookFiringFor(getActiveDesktopRuntime().initiatedWork);
}

export function getHookInitiatedWork(): InitiatedWorkEngine {
  return getActiveDesktopRuntime().initiatedWork;
}

export function getHookChatClaims(): DesktopHookChatClaims {
  return getActiveDesktopRuntime().hookChatClaims;
}

export function getHookQueue(): DesktopHookQueue {
  return getActiveDesktopRuntime().hookQueue;
}

export function getHookFiringIfAvailable(): HookFiring | null {
  const engine = getActiveDesktopRuntimeIfAccepting()?.initiatedWork;
  return engine ? hookFiringFor(engine) : null;
}

export function hookIdentity(hook: HookIdentity): HookIdentity {
  return {
    hookKey: hook.hookKey,
    triggerName: hook.triggerName,
    target: hook.target,
    ...(hook.repoId !== undefined ? { repoId: hook.repoId } : {}),
  };
}
