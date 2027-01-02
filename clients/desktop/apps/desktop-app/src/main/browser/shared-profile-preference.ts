import { randomUUID } from 'node:crypto';
import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import type {
  BrowserKeepForAllTasksResult,
  BrowserProfileRecord,
  BrowserSharedProfilePreference,
  BrowserSharedProfileState,
} from '@canopy/protocol/browser-profiles';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BrowserProfileService } from './browser-profile-service';

export const SHARED_BROWSER_PROFILE_NAME = 'Shared';

export interface SharedProfilePreferenceStore {
  read(): Promise<BrowserSharedProfilePreference | null>;
  assertWritable(): Promise<void>;
  write(
    update: (
      latest: BrowserSharedProfilePreference | null,
    ) => BrowserSharedProfilePreference,
  ): Promise<BrowserSharedProfilePreference | null>;
}

function assertPreferencesLoaded(loadError: unknown): void {
  if (loadError !== null)
    throw new BrowserProfileError(
      'storage_unavailable',
      "Preferences couldn't be read, so the Shared profile setting wasn't changed.",
    );
}

export const desktopSharedProfilePreferenceStore: SharedProfilePreferenceStore =
  {
    async read() {
      const { readPreferencesFile } = await import('../lib/preferences-store');
      return (await readPreferencesFile()).browserSharedProfile ?? null;
    },
    async assertWritable() {
      const { peekPreferencesLoadError } =
        await import('../lib/preferences-store');
      assertPreferencesLoaded(peekPreferencesLoadError());
    },
    async write(update) {
      const [{ updatePreferencesFile, peekPreferencesLoadError }, ipc] =
        await Promise.all([
          import('../lib/preferences-store'),
          import('../ipc/preferences'),
        ]);
      const normalized = await updatePreferencesFile((previous) => {
        assertPreferencesLoaded(peekPreferencesLoadError());
        return {
          browserSharedProfile: update(previous.browserSharedProfile ?? null),
        };
      });
      ipc.broadcastCommittedPreferences(normalized);
      return normalized.browserSharedProfile ?? null;
    },
  };

export interface SharedProfileCommandHost {
  service: BrowserProfileService;
  store: SharedProfilePreferenceStore;
  refreshProfileMetadata(profile: BrowserProfileRecord): Promise<void>;
  assertProfileAvailable(profileId: string): void;
  now?: () => Date;
}

export function createSharedProfileCommands(host: SharedProfileCommandHost): {
  sharedState(): Promise<BrowserSharedProfileState>;
  keepForAllTasks(request: {
    operationId: string;
    projectId: string;
    worktreeId: string;
  }): Promise<BrowserKeepForAllTasksResult>;
  setSharedForNewTasks(request: {
    enabled: boolean;
  }): Promise<BrowserSharedProfileState>;
} {
  const now = (): string => (host.now?.() ?? new Date()).toISOString();
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
  const withAgentAccess = async (
    profile: BrowserProfileRecord,
  ): Promise<BrowserProfileRecord> => {
    if (profile.agentPermissions.allowEnable) return profile;
    const updated = await host.service.repository.updateProfile(
      randomUUID(),
      profile.profileId,
      profile.metadataRevision,
      { allowEnable: true },
    );
    await host.refreshProfileMetadata(updated);
    return updated;
  };
  const sharedState = async (): Promise<BrowserSharedProfileState> => {
    await host.service.ensureReady();
    const preference = await host.store.read();
    return {
      preference,
      profile: await host.service.liveSharedProfile(preference),
    };
  };
  return {
    sharedState,
    keepForAllTasks: ({ operationId, projectId, worktreeId }) =>
      serialized(async () => {
        if (isBotProjectId(projectId))
          throw new BrowserProfileError(
            'unsupported_scope',
            "A Bot's chats already keep logins in the Bot's profile.",
          );
        const service = host.service;
        await service.taskContext(projectId, worktreeId);
        await host.store.assertWritable();
        const existing = await service.liveSharedProfile(
          await host.store.read(),
        );
        const profile = existing
          ? await withAgentAccess(existing)
          : await service.repository.createNamed(operationId, {
              displayName: SHARED_BROWSER_PROFILE_NAME,
              allowEnable: true,
            });
        host.assertProfileAvailable(profile.profileId);
        const slot = await service.taskContext(projectId, worktreeId);
        const defaulted =
          slot.defaultSelection.kind === 'named' &&
          slot.defaultSelection.profileId === profile.profileId
            ? slot
            : await service.repository.setDefault(
                randomUUID(),
                slot.scope,
                slot.incarnationId,
                slot.metadataRevision,
                { kind: 'named', profileId: profile.profileId },
              );
        await host.store.write((latest) => ({
          profileId: profile.profileId,
          enabledAt:
            latest?.profileId === profile.profileId && latest.enabledAt !== null
              ? latest.enabledAt
              : now(),
        }));
        return {
          profile,
          slot: defaulted,
          agentAccessRestored:
            existing !== null && !existing.agentPermissions.allowEnable,
        };
      }),
    setSharedForNewTasks: ({ enabled }) =>
      serialized(async () => {
        const { preference, profile } = await sharedState();
        if (!preference || !profile)
          throw new BrowserProfileError(
            'profile_unavailable',
            'Choose Keep for all tasks when a site asks you to log in, to create the Shared profile.',
          );
        await host.store.assertWritable();
        await host.store.write((latest) => ({
          profileId: latest?.profileId ?? preference.profileId,
          enabledAt: enabled ? (latest?.enabledAt ?? now()) : null,
        }));
        return sharedState();
      }),
  };
}
