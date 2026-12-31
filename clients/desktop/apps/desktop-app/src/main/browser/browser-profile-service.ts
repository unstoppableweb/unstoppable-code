import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { nativeBrowserPartitionsDir } from '@canopy/core-platform/local-sandbox/credential-locations';
import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import type { BrowserProfileCleanupJob } from '@canopy/desktop-shared/node/browser-profiles/repository';
import { clearRetiredBrowserSession } from './native-maintenance';
import { BrowserProfileNetworkPolicy, type FrameLimit } from './network-policy';
import { useBrowserSitePermissions } from './site-permissions';
import { randomUUID } from 'node:crypto';
import { lstat, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { app, session, type Session } from 'electron';
import {
  type BrowserProfileBinding,
  type BrowserProfileBindingSelection,
  isBrowserProfileBindingSelection,
  isBrowserProfileSelection,
  type AgentBrowserProfileSelection,
  type BrowserProfileSelection,
  type BrowserProfileRecord,
  type BrowserTaskScope,
  type BrowserProfilePage,
  type BrowserTaskSlot,
  type BrowserSharedProfilePreference,
  sharedProfileStartsTask,
} from '@canopy/protocol/browser-profiles';
import { BrowserProfileRepository } from '@canopy/desktop-shared/node/browser-profiles/repository';
import { uniquelyOwnedLegacyPartition } from '@canopy/desktop-shared/node/browser-profiles/lifecycle';
import {
  errorCode,
  resolveOnDisk,
} from '@canopy/desktop-shared/node/browser-profiles/storage';
import { sameBrowserTaskOwner } from '@canopy/desktop-shared/node/browser-profiles/scope-references';
import {
  browserTaskOwnerIds,
  legacyBrowserPartition,
  ownsLegacyBrowserPartition,
  isBotPrimaryBrowserOwner,
  listLiveBots,
  resolveBotBrowserProfileOwner,
  resolveBrowserTaskOwner,
  resolveRetainedBrowserTaskOwner,
  type BrowserTaskOwner,
} from '@canopy/desktop-shared/node/browser-profiles/owners';
import type { BrowserSessionSnapshot } from '@canopy/execution-engine/types/browser';
import type { BotBrowserProfileSetting } from '@canopy/protocol/canopy-core';
import {
  botIdForProjectId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { getDataDir } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveWorkspaceWorktreeDir } from '../lib/workspace-persistence';
import { readWorktreeStagedGitQuarantine } from './staged-git-quarantine';

export type SharedBrowserProfilePreferenceReader =
  () => Promise<BrowserSharedProfilePreference | null>;

export type BotBrowserProfileReader = (
  botId: BotId,
) => Promise<BotBrowserProfileSetting | null>;

export async function requestMatchesBinding(
  authority: BrowserProfileAuthority,
  projectId: string,
  requested: BrowserProfileSelection,
  bound: BrowserProfileBindingSelection | undefined,
  resolvedProfileId: string | undefined,
): Promise<boolean> {
  if (requested.kind === 'named')
    return bound?.kind === 'named' && requested.profileId === resolvedProfileId;
  if (bound?.kind === 'task' || bound?.kind === 'bot') return true;
  if (bound?.kind !== 'named' || !isBotProjectId(projectId)) return false;
  const botNamed = await authority.botNamedProfileId?.(projectId);
  return botNamed !== undefined && botNamed === resolvedProfileId;
}

export interface BrowserProfileOpenContext {
  selection?: BrowserProfileSelection;
  switching?: true;
  opener?: BrowserProfileBindingSelection;
  actor?: 'user' | 'agent';
}

export interface BrowserProfileResolution {
  agentEnableRequired?: boolean;
  owner: BrowserTaskOwner;
  profile: BrowserProfileRecord;
  binding: BrowserProfileBinding;
  partition: string;
}

export interface BrowserProfileAuthority {
  resolve(
    projectId: string,
    worktreeId: string,
    persisted?: BrowserSessionSnapshot,
    context?: BrowserProfileOpenContext,
  ): Promise<BrowserProfileResolution>;
  assertActive(resolution: BrowserProfileResolution): Promise<void>;
  botNamedProfileId?(projectId: string): Promise<string | undefined>;
  commitBinding?<T>(
    resolution: BrowserProfileResolution,
    commit: () => Promise<T>,
  ): Promise<T>;
  acquireSession(resolution: BrowserProfileResolution): Promise<Session>;
  limitFrames?(
    native: Session,
    contentsId: number,
    allows: FrameLimit,
  ): () => void;
}

export class BrowserProfileService implements BrowserProfileAuthority {
  readonly repository: BrowserProfileRepository;
  private initialization?: Promise<void>;
  private readonly sessions = new Map<string, Session>();
  private readonly networkPolicies = new WeakMap<
    Session,
    BrowserProfileNetworkPolicy
  >();
  private readonly sessionAcquisitions = new Map<string, Promise<Session>>();
  private purge?: Promise<void>;
  private prepareCleanup?: (job: BrowserProfileCleanupJob) => Promise<void>;
  setCleanupPreparation(
    prepare: NonNullable<BrowserProfileService['prepareCleanup']>,
  ): void {
    this.prepareCleanup = prepare;
  }
  readonly cleanupErrors = new Map<string, string>();
  private readonly clearedRetiredPartitions = new Set<string>();

  constructor(
    readonly dataRoot: string,
    readonly sessionRoot: string,
    readonly userDataRoot: string = sessionRoot,
  ) {
    this.repository = new BrowserProfileRepository(
      join(dataRoot, 'browser-profiles'),
    );
  }

  private async ownsOnDisk(partition: string): Promise<boolean> {
    const directory = this.nativePath(partition);
    try {
      const key = (path: string): string =>
        hostOperatingSystem() === 'win32' ? path.toLowerCase() : path;
      const top = key(resolve(this.userDataRoot));
      const under = top.endsWith(sep) ? top : top + sep;
      for (let dir = resolve(this.sessionRoot); ; dir = dirname(dir)) {
        const entry = await lstat(dir).catch(() => undefined);
        if (entry?.isSymbolicLink()) return false;
        if (key(dir) === top || !key(dir).startsWith(under)) break;
        if (dirname(dir) === dir) break;
      }
      const [actual, sessionRoot] = await Promise.all([
        resolveOnDisk(directory),
        resolveOnDisk(this.sessionRoot),
      ]);
      const expected = join(
        sessionRoot,
        basename(nativeBrowserPartitionsDir(this.sessionRoot)),
        basename(directory),
      );
      if (key(actual) !== key(expected)) return false;
      const entry = await lstat(actual).catch((error: unknown) => {
        if (errorCode(error) === 'ENOENT') return undefined;
        throw error;
      });
      return !entry || entry.isDirectory();
    } catch {
      return false;
    }
  }

  private async assertSessionStoreOwned(partition: string): Promise<void> {
    if (!(await this.ownsOnDisk(partition)))
      throw new BrowserProfileError(
        'recovery_required',
        'The browser runtime reported an unexpected storage directory.',
      );
  }

  private async assertOwnsOnDisk(partition: string): Promise<void> {
    if (!(await this.ownsOnDisk(partition)))
      throw new BrowserProfileError(
        'recovery_required',
        "Browser storage is not this app's own directory.",
      );
  }

  private async removeRetiredStore(partition: string): Promise<void> {
    const directory = this.nativePath(partition);
    const aside = join(dirname(directory), `.retired-${basename(directory)}`);
    await this.assertOwnsOnDisk(partition);
    try {
      await rename(directory, aside);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    let entry;
    try {
      entry = await lstat(aside);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      !(await this.ownsOnDisk(partition))
    ) {
      await rename(aside, directory).catch(() => undefined);
      throw new BrowserProfileError(
        'recovery_required',
        'Retired browser storage is not an owned directory.',
      );
    }
    await rm(aside, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }

  private nativePath(partition: string): string {
    if (!/^persist:canopy-browser-[a-zA-Z0-9_%.-]+$/.test(partition))
      throw new BrowserProfileError(
        'recovery_required',
        'Invalid native browser partition locator.',
      );
    return resolve(
      nativeBrowserPartitionsDir(this.sessionRoot),
      partition.slice('persist:'.length).toLowerCase(),
    );
  }

  ensureReady(): Promise<void> {
    this.initialization ??= this.reconcileOwners()
      .then(() => {
        void this.purgeRetired().catch(() => undefined);
      })
      .catch((error: unknown) => {
        this.initialization = undefined;
        throw error;
      });
    return this.initialization;
  }

  async taskContext(
    projectId: string,
    worktreeId: string,
  ): Promise<BrowserTaskSlot> {
    await this.ensureReady();
    const owner = await resolveBrowserTaskOwner(
      this.dataRoot,
      projectId,
      worktreeId,
    );
    if (!owner)
      throw new BrowserProfileError(
        'scope_unresolved',
        'Open an existing worktree or work entry.',
      );
    const existing = await this.repository.getTask(owner.scope);
    if (
      existing?.lifecycle === 'active' &&
      existing.ownerCreatedAt === owner.createdAt
    )
      return existing;
    return this.repository.ensureSlot(
      owner.scope,
      owner.createdAt,
      randomUUID(),
    );
  }

  async listProfiles(
    offset = 0,
    scope?: BrowserTaskScope,
    alsoProfileId?: string,
  ): Promise<BrowserProfilePage> {
    await this.ensureReady();
    return this.repository.listPage(offset, scope, alsoProfileId);
  }

  async botTabProfile(
    projectId: string,
    worktreeId: string,
  ): Promise<{ profileId: string; botOwn: boolean } | null> {
    if (botIdForProjectId(projectId) === null) return null;
    await this.ensureReady();
    const owner = await resolveBrowserTaskOwner(
      this.dataRoot,
      projectId,
      worktreeId,
    );
    if (!owner) return null;
    const selection = await this.botSelection(owner);
    if (selection.kind === 'named')
      return { profileId: selection.profileId, botOwn: false };
    const scopeOwner =
      selection.kind === 'bot' ? await this.botProfileOwnerFor(owner) : owner;
    const slot =
      scopeOwner && (await this.repository.getTask(scopeOwner.scope));
    return scopeOwner &&
      slot?.lifecycle === 'active' &&
      slot.ownerCreatedAt === scopeOwner.createdAt &&
      slot.taskProfileId
      ? { profileId: slot.taskProfileId, botOwn: selection.kind === 'bot' }
      : null;
  }

  async resolveAgentSelection(
    selection: AgentBrowserProfileSelection,
  ): Promise<BrowserProfileSelection> {
    if (selection.kind === 'task') return selection;
    if (selection.profileId !== undefined)
      return { kind: 'named', profileId: selection.profileId };
    const name = selection.displayName?.trim();
    if (!name)
      throw new BrowserProfileError(
        'invalid_request',
        'Give exactly one of profileId or displayName.',
      );
    await this.ensureReady();
    const matches = await this.repository.findNamedByDisplayName(name);
    if (matches.length === 1)
      return { kind: 'named', profileId: matches[0].profileId };
    if (matches.length === 0)
      throw new BrowserProfileError(
        'profile_unavailable',
        `No Named profile is called "${name}". Call browser.profile.list to see the profiles.`,
      );
    throw new BrowserProfileError(
      'invalid_request',
      `Several Named profiles are called "${name}": ${matches
        .map((profile) => profile.profileId)
        .join(', ')}. Pass one profileId instead.`,
    );
  }

  private async reconcileOwners(): Promise<void> {
    for (const slot of await this.repository.listTaskSlots()) {
      if (slot.lifecycle === 'retired') continue;
      const ids = browserTaskOwnerIds(slot.scope);
      const owner = await resolveRetainedBrowserTaskOwner(
        this.dataRoot,
        ids.projectId,
        ids.worktreeId,
      );
      const currentIds = owner ? browserTaskOwnerIds(owner.scope) : ids;
      if (!owner || owner.createdAt !== slot.ownerCreatedAt) {
        const operationId = slot.retirementOperationId ?? randomUUID();
        if (slot.lifecycle === 'active')
          await this.repository.prepareRetirement(
            slot.scope,
            slot.ownerCreatedAt,
            operationId,
            slot.legacyOwnershipResolved
              ? undefined
              : await this.legacyPartitionForOwner({
                  ...ids,
                  scope: slot.scope,
                  createdAt: slot.ownerCreatedAt,
                }),
          );
        await this.repository.commitRetirement(operationId, {
          kind: 'owner_removed',
          ownerOperationId: operationId,
        });
      } else if (
        slot.lifecycle === 'retirement_pending' &&
        slot.retirementOperationId
      ) {
        const retirement = (await this.repository.getRetirements()).find(
          (entry) => entry.operationId === slot.retirementOperationId,
        );
        if (retirement) {
          try {
            process.kill(retirement.initiatorPid, 0);
            continue;
          } catch (error) {
            if (errorCode(error) !== 'ESRCH') continue;
          }
        }
        if (slot.scope.kind === 'worktree') {
          const staged = await readWorktreeStagedGitQuarantine(
            currentIds.projectId,
            currentIds.worktreeId,
            slot.ownerCreatedAt,
          );
          if (staged === 'unresolved') continue;
          if (staged?.teardown?.phase === 'verified') {
            await this.repository.commitRetirement(slot.retirementOperationId, {
              kind: 'git_quarantine',
              ownerOperationId: slot.retirementOperationId,
            });
            continue;
          }
          if (staged?.teardown) continue;
          try {
            await lstat(
              await resolveWorkspaceWorktreeDir(
                currentIds.projectId,
                currentIds.worktreeId,
              ),
            );
          } catch {
            continue;
          }
        }
        await this.repository.abortRetirement(slot.retirementOperationId);
      }
    }
  }

  private botProfileReader?: BotBrowserProfileReader;
  setBotBrowserProfileReader(reader: BotBrowserProfileReader): void {
    this.botProfileReader = reader;
  }

  private sharedPreferenceReader?: SharedBrowserProfilePreferenceReader;
  setSharedProfilePreferenceReader(
    reader: SharedBrowserProfilePreferenceReader,
  ): void {
    this.sharedPreferenceReader = reader;
  }

  async liveSharedProfile(
    preference: BrowserSharedProfilePreference | null,
  ): Promise<BrowserProfileRecord | null> {
    if (!preference) return null;
    const profile = await this.repository
      .get(preference.profileId)
      .catch((error: unknown) => {
        if (
          error instanceof BrowserProfileError &&
          error.code === 'profile_unavailable'
        )
          return null;
        throw error;
      });
    return profile?.kind === 'named' ? profile : null;
  }

  private async sharedSelection(
    owner: BrowserTaskOwner,
    slot: BrowserTaskSlot | null,
  ): Promise<BrowserProfileSelection | null> {
    const reader = this.sharedPreferenceReader;
    if (!reader || isBotProjectId(owner.projectId)) return null;
    const untouched =
      !slot ||
      (slot.lifecycle === 'retired' &&
        slot.ownerCreatedAt !== owner.createdAt) ||
      (slot.lifecycle === 'active' &&
        slot.ownerCreatedAt === owner.createdAt &&
        slot.metadataRevision === 0 &&
        slot.taskProfileId === undefined);
    if (!untouched) return null;
    let preference: BrowserSharedProfilePreference | null;
    try {
      preference = await reader();
    } catch (error) {
      logMainProcessWarn(
        '[browser-profiles] Could not read the Shared profile preference',
        error,
      );
      return null;
    }
    if (!sharedProfileStartsTask(preference, owner.createdAt)) return null;
    let profile: BrowserProfileRecord | null;
    try {
      profile = await this.liveSharedProfile(preference);
    } catch (error) {
      logMainProcessWarn(
        '[browser-profiles] Could not read the Shared profile',
        error,
      );
      return null;
    }
    return profile?.agentPermissions.allowEnable
      ? { kind: 'named', profileId: profile.profileId }
      : null;
  }

  private async readBotSetting(
    reader: BotBrowserProfileReader,
    botId: BotId,
  ): Promise<BotBrowserProfileSetting | null> {
    try {
      return await reader(botId);
    } catch (error) {
      logMainProcessWarn(
        '[browser-profiles] Could not read a Bot browser profile setting',
        error,
      );
      throw new BrowserProfileError(
        'storage_unavailable',
        "The Bot's browser profile setting couldn't be read. Try again.",
      );
    }
  }

  private async botSelection(
    owner: BrowserTaskOwner,
  ): Promise<BrowserProfileBindingSelection> {
    const task = { kind: 'task' } as const;
    const botId = botIdForProjectId(owner.projectId);
    if (botId === null || !this.botProfileReader) return task;
    const setting = await this.readBotSetting(this.botProfileReader, botId);
    if (setting === null || setting.kind === 'per_task') return task;
    if (setting.kind === 'named') {
      const named = await this.repository
        .get(setting.profileId)
        .catch((error: unknown) => {
          if (
            error instanceof BrowserProfileError &&
            error.code === 'profile_unavailable'
          )
            return undefined;
          throw error;
        });
      if (named?.kind === 'named')
        return { kind: 'named', profileId: named.profileId };
    }
    return isBotPrimaryBrowserOwner(owner) ? task : { kind: 'bot' };
  }

  async botsNamingProfile(profileId: string): Promise<string[]> {
    const reader = this.botProfileReader;
    if (!reader) return [];
    const bots = await listLiveBots(this.dataRoot).catch((error: unknown) => {
      logMainProcessWarn('[browser-profiles] Could not list Bots', error);
      return [];
    });
    const named = await Promise.all(
      bots.map(async ({ botId, name }) => {
        const setting = await reader(botId).catch((error: unknown) => {
          logMainProcessWarn(
            '[browser-profiles] Could not read a Bot browser profile setting for a delete preview',
            error,
          );
          return null;
        });
        return setting?.kind === 'named' && setting.profileId === profileId
          ? name
          : undefined;
      }),
    );
    return named.filter((name) => name !== undefined);
  }

  async botNamedProfileId(projectId: string): Promise<string | undefined> {
    const botId = botIdForProjectId(projectId);
    const reader = this.botProfileReader;
    if (botId === null || !reader) return undefined;
    const setting = await this.readBotSetting(reader, botId);
    return setting?.kind === 'named' ? setting.profileId : undefined;
  }

  private async botProfileOwnerFor(
    owner: BrowserTaskOwner,
  ): Promise<BrowserTaskOwner | null> {
    if (!isBotProjectId(owner.projectId) || isBotPrimaryBrowserOwner(owner))
      return null;
    return resolveBotBrowserProfileOwner(this.dataRoot, owner.projectId);
  }

  private async assertBotProfile(
    owner: BrowserTaskOwner,
    profile: BrowserProfileRecord,
  ): Promise<void> {
    const bot = await this.botProfileOwnerFor(owner);
    const botSlot = bot && (await this.repository.getTask(bot.scope));
    if (
      !bot ||
      !botSlot ||
      botSlot.lifecycle !== 'active' ||
      botSlot.ownerCreatedAt !== bot.createdAt ||
      profile.owner.kind !== 'task' ||
      profile.owner.taskIncarnationId !== botSlot.incarnationId ||
      !sameBrowserTaskOwner(profile.owner.taskScope, bot.scope)
    )
      throw new BrowserProfileError(
        'scope_unresolved',
        "The browser profile isn't this Bot's.",
      );
  }

  private async botProfile(
    owner: BrowserTaskOwner,
  ): Promise<BrowserProfileRecord> {
    const bot = await this.botProfileOwnerFor(owner);
    if (!bot)
      throw new BrowserProfileError(
        'scope_unresolved',
        'Open the browser in an existing chat of this Bot.',
      );
    const slot = await this.repository.getTask(bot.scope);
    return slot?.lifecycle === 'active' &&
      slot.ownerCreatedAt === bot.createdAt &&
      slot.taskProfileId
      ? this.repository.get(slot.taskProfileId)
      : this.repository.ensureTask(bot.scope, bot.createdAt, randomUUID());
  }

  async legacyPartitionForOwner(
    owner: BrowserTaskOwner,
  ): Promise<string | undefined> {
    return uniquelyOwnedLegacyPartition(this.repository, this.dataRoot, owner);
  }

  async resolve(
    projectId: string,
    worktreeId: string,
    persisted?: BrowserSessionSnapshot,
    context: BrowserProfileOpenContext = {},
  ): Promise<BrowserProfileResolution> {
    if (
      context.selection !== undefined &&
      !isBrowserProfileSelection(context.selection)
    )
      throw new BrowserProfileError(
        'invalid_request',
        'Invalid browser profile selection.',
      );
    if (
      context.opener !== undefined &&
      !isBrowserProfileBindingSelection(context.opener)
    )
      throw new BrowserProfileError(
        'invalid_request',
        'Invalid browser profile selection.',
      );
    await this.ensureReady();
    const owner = await resolveBrowserTaskOwner(
      this.dataRoot,
      projectId,
      worktreeId,
    );
    if (!owner)
      throw new BrowserProfileError(
        'scope_unresolved',
        'Open the browser in an existing worktree or work entry.',
      );
    let slot = await this.repository.getTask(owner.scope);
    let profile: BrowserProfileRecord;
    const opener = context.selection === undefined ? context.opener : undefined;
    let selection: BrowserProfileBindingSelection = persisted?.profile
      ?.selection ??
      context.selection ??
      opener ??
      slot?.defaultSelection ?? { kind: 'task' as const };
    let sharedDefault = false;
    if (
      !persisted?.profile &&
      !opener &&
      !context.switching &&
      selection.kind === 'task'
    ) {
      selection = await this.botSelection(owner);
      if (selection.kind === 'task' && context.selection === undefined) {
        const shared = await this.sharedSelection(owner, slot);
        if (shared) {
          selection = shared;
          sharedDefault = true;
        }
      }
    }
    if (persisted?.profile) {
      if (
        !slot ||
        slot.lifecycle !== 'active' ||
        slot.ownerCreatedAt !== owner.createdAt ||
        slot.incarnationId !== persisted.profile.taskIncarnationId
      )
        throw new BrowserProfileError(
          'scope_retired',
          'This browser tab belongs to an unavailable task incarnation.',
        );
      if (
        context.selection &&
        !(await requestMatchesBinding(
          this,
          owner.projectId,
          context.selection,
          selection,
          persisted.profile.resolvedProfileId,
        ))
      )
        throw new BrowserProfileError(
          'invalid_request',
          'Use profile switching to change an existing tab.',
        );
      profile = await this.repository.get(persisted.profile.resolvedProfileId);
      if (
        profile.kind !== (selection.kind === 'bot' ? 'task' : selection.kind) ||
        (selection.kind === 'named' &&
          selection.profileId !== profile.profileId)
      )
        throw new BrowserProfileError(
          'profile_unavailable',
          'The browser profile binding is inconsistent.',
        );
      if (profile.storageGeneration !== persisted.profile.storageGeneration)
        throw new BrowserProfileError(
          'profile_unavailable',
          'This browser tab references retired profile storage.',
        );
      if (selection.kind === 'bot') {
        await this.assertBotProfile(owner, profile);
      } else if (
        profile.owner.kind === 'task' &&
        (profile.owner.taskIncarnationId !== slot.incarnationId ||
          !sameBrowserTaskOwner(profile.owner.taskScope, owner.scope))
      )
        throw new BrowserProfileError(
          'scope_unresolved',
          'The browser profile belongs to another task.',
        );
    } else if (selection.kind === 'bot') {
      if (
        !slot ||
        slot.lifecycle !== 'active' ||
        slot.ownerCreatedAt !== owner.createdAt
      )
        slot = await this.repository.ensureSlot(
          owner.scope,
          owner.createdAt,
          randomUUID(),
        );
      profile = await this.botProfile(owner);
    } else if (selection.kind === 'named') {
      if (
        !slot ||
        slot.lifecycle !== 'active' ||
        slot.ownerCreatedAt !== owner.createdAt
      )
        slot = await this.repository.ensureSlot(
          owner.scope,
          owner.createdAt,
          randomUUID(),
        );
      profile = await this.repository.get(selection.profileId);
      if (profile.kind !== 'named')
        throw new BrowserProfileError(
          'invalid_request',
          'Use the Task selection for a task-owned profile.',
        );
      if (sharedDefault)
        slot = await this.repository
          .setDefault(
            randomUUID(),
            owner.scope,
            slot.incarnationId,
            slot.metadataRevision,
            selection,
          )
          .catch((error: unknown) => {
            if (
              !(error instanceof BrowserProfileError) ||
              error.code !== 'stale_revision'
            )
              throw error;
            logMainProcessWarn(
              '[browser-profiles] Could not keep the Shared profile as the task default',
              error,
            );
            return slot;
          });
    } else {
      let legacy: string | undefined;
      if (
        ownsLegacyBrowserPartition(owner) &&
        (!slot ||
          (!slot.legacyOwnershipResolved &&
            slot.lifecycle === 'active' &&
            slot.ownerCreatedAt === owner.createdAt))
      ) {
        const partition = legacyBrowserPartition(
          owner.projectId,
          owner.worktreeId,
        );
        try {
          const stats = await lstat(this.nativePath(partition));
          if (!stats.isDirectory() || stats.isSymbolicLink())
            throw new BrowserProfileError(
              'recovery_required',
              'The legacy browser storage is not an owned directory.',
            );
          legacy = await this.legacyPartitionForOwner(owner);
          if (!legacy)
            throw new BrowserProfileError(
              'recovery_required',
              'The legacy browser profile has ambiguous ownership and was preserved as a migration source.',
            );
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw error;
        }
      }
      profile =
        slot?.lifecycle === 'active' &&
        slot.ownerCreatedAt === owner.createdAt &&
        slot.taskProfileId
          ? await this.repository.get(slot.taskProfileId)
          : await this.repository.ensureTask(
              owner.scope,
              owner.createdAt,
              randomUUID(),
              legacy,
            );
      slot = await this.repository.getTask(owner.scope);
    }
    if (!slot)
      throw new BrowserProfileError(
        'recovery_required',
        'Browser task metadata was not persisted.',
      );
    const agentEnableRequired =
      context.actor === 'agent' && !persisted?.profile;
    if (agentEnableRequired && !profile.agentPermissions.allowEnable)
      throw new BrowserProfileError(
        'agent_enable_denied',
        'This profile does not allow agents to open new tabs. Enable it in Browser settings or use an existing tab.',
      );
    return {
      agentEnableRequired,
      owner,
      profile,
      partition: await this.repository.getNativePartition(
        profile.profileId,
        profile.storageGeneration,
      ),
      binding: {
        selection,
        resolvedProfileId: profile.profileId,
        storageGeneration: profile.storageGeneration,
        runtimeGeneration: (persisted?.profile?.runtimeGeneration ?? 0) + 1,
        taskIncarnationId: slot.incarnationId,
      },
    };
  }

  async assertActive(resolution: BrowserProfileResolution): Promise<void> {
    const owner = await resolveBrowserTaskOwner(
      this.dataRoot,
      resolution.owner.projectId,
      resolution.owner.worktreeId,
    );
    const slot = await this.repository.getTask(resolution.owner.scope);
    if (
      !owner ||
      owner.createdAt !== resolution.owner.createdAt ||
      !slot ||
      slot.lifecycle !== 'active' ||
      slot.incarnationId !== resolution.binding.taskIncarnationId
    )
      throw new BrowserProfileError(
        'scope_retired',
        'The browser task was retired while the operation was pending.',
      );
    const current = await this.repository.get(resolution.profile.profileId);
    if (resolution.binding.selection.kind === 'bot')
      await this.assertBotProfile(owner, current);
    if (resolution.agentEnableRequired && !current.agentPermissions.allowEnable)
      throw new BrowserProfileError(
        'agent_enable_denied',
        'Agent enable permission was revoked before the new tab committed.',
      );
    await this.repository.getNativePartition(
      resolution.profile.profileId,
      resolution.binding.storageGeneration,
    );
  }

  async acquireSession(resolution: BrowserProfileResolution): Promise<Session> {
    await this.assertActive(resolution);
    let acquisition = this.sessionAcquisitions.get(resolution.partition);
    if (!acquisition) {
      acquisition = this.initializeSession(
        resolution.profile,
        resolution.partition,
      );
      this.rememberSessionAcquisition(resolution.partition, acquisition);
    }
    const native = await acquisition;
    await this.assertSessionStoreOwned(resolution.partition);
    return native;
  }

  private rememberSessionAcquisition(
    partition: string,
    acquisition: Promise<Session>,
  ): void {
    this.sessionAcquisitions.set(partition, acquisition);
    void acquisition.catch((error: unknown) => {
      if (
        !(error instanceof Error && unverifiedNativeSessions.has(error)) &&
        this.sessionAcquisitions.get(partition) === acquisition
      )
        this.sessionAcquisitions.delete(partition);
    });
  }

  async commitBinding<T>(
    resolution: BrowserProfileResolution,
    commit: () => Promise<T>,
  ): Promise<T> {
    await this.assertActive(resolution);
    return this.repository.withActiveBinding(
      {
        profileId: resolution.profile.profileId,
        storageGeneration: resolution.binding.storageGeneration,
        scope: resolution.owner.scope,
        incarnationId: resolution.binding.taskIncarnationId,
        agentEnable: resolution.agentEnableRequired,
      },
      commit,
    );
  }

  private async initializeSession(
    profile: BrowserProfileRecord,
    partition: string,
  ): Promise<Session> {
    await this.assertSessionStoreOwned(partition);
    const native = session.fromPartition(partition);
    this.sessions.set(partition, native);
    const nativePath = native.storagePath;
    if (!nativePath || resolve(nativePath) !== this.nativePath(partition)) {
      const error = new BrowserProfileError(
        'recovery_required',
        'The browser runtime reported an unexpected storage directory.',
      );
      unverifiedNativeSessions.add(error);
      throw error;
    }
    if (!this.networkPolicies.has(native))
      this.networkPolicies.set(native, new BrowserProfileNetworkPolicy(native));
    useBrowserSitePermissions(native);
    const rehomed = await this.repository.recordNativePath(
      profile.profileId,
      profile.storageGeneration,
      nativePath,
    );
    if (rehomed)
      logMainProcessWarn(
        "Browser profile storage was recorded under another session data root; it now uses this app's own directory, and the other one is left untouched.",
        {
          profileId: profile.profileId,
          storageGeneration: profile.storageGeneration,
        },
      );
    return native;
  }

  isCleanupLoaded(partition: string): boolean {
    return this.sessions.has(partition);
  }

  limitFrames(
    native: Session,
    contentsId: number,
    allows: FrameLimit,
  ): () => void {
    return this.networkPolicy(native).limitFrames(contentsId, allows);
  }

  networkPolicy(native: Session): BrowserProfileNetworkPolicy {
    const policy = this.networkPolicies.get(native);
    if (!policy)
      throw new BrowserProfileError(
        'recovery_required',
        'The browser Session policy is unavailable.',
      );
    return policy;
  }

  async storageDirectory(
    profileId: string,
    generation: number,
  ): Promise<string> {
    const partition = await this.repository.getNativePartition(
      profileId,
      generation,
    );
    const directory = this.nativePath(partition);
    await this.assertOwnsOnDisk(partition);
    try {
      const entry = await lstat(directory);
      if (!entry.isDirectory() || entry.isSymbolicLink())
        throw new BrowserProfileError(
          'recovery_required',
          'Browser storage is not an owned directory.',
        );
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    return directory;
  }

  async existingSession(
    profileId: string,
    generation: number,
  ): Promise<Session | undefined> {
    const profile = await this.repository.get(profileId);
    const partition = await this.repository.getNativePartition(
      profileId,
      generation,
    );
    let acquisition = this.sessionAcquisitions.get(partition);
    if (acquisition) {
      const native = await acquisition;
      await this.assertSessionStoreOwned(partition);
      return native;
    }
    const directory = await this.storageDirectory(profileId, generation);
    try {
      await lstat(directory);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    acquisition = this.initializeSession(profile, partition);
    this.rememberSessionAcquisition(partition, acquisition);
    const native = await acquisition;
    await this.assertSessionStoreOwned(partition);
    return native;
  }

  purgeRetired(): Promise<void> {
    if (this.purge) return this.purge;
    const operation = this.performPurge().finally(() => {
      this.purge = undefined;
    });
    this.purge = operation;
    return operation;
  }
  private async performPurge(): Promise<void> {
    const jobs = await this.repository.getCleanupJobs();
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(2, jobs.length) }, async () => {
        while (cursor < jobs.length) {
          const job = jobs[cursor++];
          try {
            await this.repository.assertCleanupSafe(job);
            const loaded = this.sessions.get(job.partition);
            if (loaded && this.networkPolicy(loaded).hasControls) continue;
            await this.prepareCleanup?.(job);
            const expected = this.nativePath(job.partition);
            if (job.nativePath && resolve(job.nativePath) !== expected)
              throw new BrowserProfileError(
                'recovery_required',
                'The retired browser directory no longer matches its recorded locator.',
              );
            if (loaded) {
              if (this.clearedRetiredPartitions.has(job.partition)) continue;
              await this.assertOwnsOnDisk(job.partition);
              if (
                !loaded.storagePath ||
                resolve(loaded.storagePath) !== this.nativePath(job.partition)
              ) {
                throw new BrowserProfileError(
                  'recovery_required',
                  'The loaded browser runtime has an unverified storage directory.',
                );
              }
              this.networkPolicy(loaded).fence();
              await clearRetiredBrowserSession(
                loaded,
                this.networkPolicy(loaded),
              );
              this.clearedRetiredPartitions.add(job.partition);
              this.cleanupErrors.delete(job.jobId);
              continue;
            }
            await this.removeRetiredStore(job.partition);
            await this.repository.completeCleanup(job.jobId);
            this.cleanupErrors.delete(job.jobId);
          } catch (error) {
            this.cleanupErrors.set(
              job.jobId,
              error instanceof BrowserProfileError
                ? error.message
                : 'Browser data cleanup will be retried.',
            );
          }
        }
      }),
    );
  }
}

const unverifiedNativeSessions = new WeakSet<Error>();

let singleton: BrowserProfileService | undefined;
export function getBrowserProfileService(): BrowserProfileService {
  if (singleton) return singleton;
  const service = new BrowserProfileService(
    getDataDir(),
    app.getPath('sessionData'),
    app.getPath('userData'),
  );
  service.setSharedProfilePreferenceReader(async () => {
    const { readPreferencesFile } = await import('../lib/preferences-store');
    return (await readPreferencesFile()).browserSharedProfile ?? null;
  });
  service.setBotBrowserProfileReader(async (botId) =>
    (
      await import('./bot-browser-profile-setting')
    ).readBotBrowserProfileSetting(botId),
  );
  singleton = service;
  return service;
}
