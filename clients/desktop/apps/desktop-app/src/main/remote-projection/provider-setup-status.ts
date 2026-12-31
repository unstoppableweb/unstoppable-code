import {
  deriveProviderSetupState,
  type ProviderSetupFacts,
} from '@canopy/protocol/models';
import {
  REMOTE_CONTROL_MANAGED_PROVIDERS,
  type RemoteControlChatProviderAvailability,
  type RemoteControlManagedProvider,
  type RemoteControlProviderSetupStatuses,
} from '@canopy/protocol/remote-control/shell';
import { peekAntigravitySignIn } from '../antigravity/account';
import {
  onCursorReadCommitted,
  peekCursorRuntimeAvailability,
  probeCursorRuntimeStatus,
  type CursorReadOutcome,
} from '../cursor/runtime-availability';
import {
  onCursorSignInRequiredChanged,
  peekCursorSignInRequired,
} from '../cursor/sign-in-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';

export {
  deriveProviderSetupState,
  type ProviderSetupFacts,
} from '@canopy/protocol/models';

const REFRESH_INTERVAL_MS = 60_000;
const CATALOG_REREAD_MS = 10_000;

let facts = new Map<RemoteControlManagedProvider, ProviderSetupFacts>();
let refreshedAt = 0;
let catalogChanged = false;
let refreshing: Promise<boolean> | undefined;
let observingCatalog = false;
let primed = false;

export function providerSetupForDestination(
  setup: RemoteControlProviderSetupStatuses,
  destination: { readonly antigravity: boolean },
): RemoteControlProviderSetupStatuses {
  if (destination.antigravity) return setup;
  const kept = { ...setup };
  delete kept.antigravity;
  return kept;
}

export function peekProviderSetupFacts(
  provider: RemoteControlManagedProvider,
): ProviderSetupFacts | undefined {
  return facts.get(provider);
}

export function isProviderSetupWatched(): boolean {
  return primed;
}

export function peekRemoteControlProviderSetup(
  availability: RemoteControlChatProviderAvailability,
): RemoteControlProviderSetupStatuses {
  const sinceRead = Date.now() - refreshedAt;
  if (
    primed &&
    (sinceRead >= REFRESH_INTERVAL_MS ||
      (catalogChanged && sinceRead >= CATALOG_REREAD_MS))
  )
    void refreshProviderSetupFacts();
  const statuses: RemoteControlProviderSetupStatuses = {};
  for (const provider of REMOTE_CONTROL_MANAGED_PROVIDERS) {
    const state = deriveProviderSetupState({
      available: availability[provider],
      signInRequired:
        (provider === 'antigravity' &&
          peekAntigravitySignIn() === 'required') ||
        (provider === 'cursor' && peekCursorSignInRequired()),
      facts: facts.get(provider),
    });
    if (state) statuses[provider] = state;
  }
  return statuses;
}

async function readAntigravityFacts(): Promise<ProviderSetupFacts> {
  const { antigravityRuntimeStatus, readAntigravityConnectionEnabled } =
    await import('../antigravity/connection');
  const [status, enabled] = await Promise.all([
    antigravityRuntimeStatus(),
    readAntigravityConnectionEnabled(),
  ]);
  return {
    supported: status.supported,
    installed: status.installed,
    enabled: enabled ?? 'unreadable',
  };
}

const CURSOR_ACCOUNT_RECHECK_MS = 30_000;

async function readCursorFacts(): Promise<ProviderSetupFacts | null> {
  const { getCursorRuntimeArtifact } =
    await import('@canopy/desktop-shared/node/cursor/runtime-metadata');
  if (!getCursorRuntimeArtifact()) return { supported: false };
  try {
    await probeCursorRuntimeStatus({ requireDaemon: true });
  } catch (error) {
    logMainProcessWarn('[provider-setup-status] Cursor status read failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (peekCursorSignInRequired() && peekCursorRuntimeAvailability() === true) {
    try {
      const { readCursorAccount } = await import('../cursor/connection');
      await readCursorAccount(AbortSignal.timeout(CURSOR_ACCOUNT_RECHECK_MS), {
        fresh: true,
      });
    } catch (error) {
      logMainProcessWarn('[provider-setup-status] Cursor account read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return null;
}

async function readCopilotFacts(): Promise<ProviderSetupFacts> {
  const { getCopilotRuntimeArtifact } =
    await import('@canopy/desktop-shared/node/copilot/runtime-metadata');
  if (!getCopilotRuntimeArtifact()) return { supported: false };
  const { readPreferencesFile } = await import('../lib/preferences-store');
  return {
    supported: true,
    enabled: (await readPreferencesFile()).copilotEnabled === true,
  };
}

async function readOpenCodeFacts(): Promise<ProviderSetupFacts> {
  const { getOpenCodeRuntimeArtifact } =
    await import('@canopy/desktop-shared/node/opencode/runtime-metadata');
  if (!getOpenCodeRuntimeArtifact()) return { supported: false };
  const { readPreferencesFile } = await import('../lib/preferences-store');
  return {
    supported: true,
    enabled: (await readPreferencesFile()).opencodeEnabled === true,
  };
}

const READERS: Readonly<
  Record<
    Exclude<RemoteControlManagedProvider, 'cursor'>,
    () => Promise<ProviderSetupFacts>
  >
> = {
  antigravity: readAntigravityFacts,
  copilot: readCopilotFacts,
  opencode: readOpenCodeFacts,
};

function sameFacts(
  left: ProviderSetupFacts | undefined,
  right: ProviderSetupFacts | undefined,
): boolean {
  return (
    left?.supported === right?.supported &&
    left?.installed === right?.installed &&
    left?.enabled === right?.enabled
  );
}

function observeCatalog(): void {
  if (observingCatalog) return;
  observingCatalog = true;
  void import('./agent-catalog-compatibility')
    .then(({ onModelCatalogChanged }) =>
      onModelCatalogChanged((): Promise<void> => {
        catalogChanged = true;
        return Promise.resolve();
      }),
    )
    .catch(() => {
      observingCatalog = false;
    });
}

export function publishProviderSetupProjections(): void {
  publishedCursorKey = cursorKey();
  cursorPublishes += 1;
  requestDesktopSessionSnapshotInvalidation('provider-setup.facts');
  void import('../models/model-registry')
    .then(({ broadcastModelRegistryUpdated }) => {
      broadcastModelRegistryUpdated();
    })
    .catch((error: unknown) => {
      logMainProcessWarn('[provider-setup-status] registry push failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

const readGenerations = new Map<RemoteControlManagedProvider, number>();

function beginRead(provider: RemoteControlManagedProvider): number {
  const generation = (readGenerations.get(provider) ?? 0) + 1;
  readGenerations.set(provider, generation);
  return generation;
}

function storeRead(
  provider: RemoteControlManagedProvider,
  generation: number,
  read: ProviderSetupFacts,
): boolean {
  if (readGenerations.get(provider) !== generation) return false;
  if (sameFacts(facts.get(provider), read)) return false;
  facts = new Map(facts).set(provider, read);
  return true;
}

async function readFacts(): Promise<boolean> {
  let changed = false;
  let cursorRead: Promise<unknown> | undefined;
  for (const provider of REMOTE_CONTROL_MANAGED_PROVIDERS) {
    if (provider === 'cursor') {
      cursorRead = refreshCursorSetupFacts().catch((error: unknown) => {
        logMainProcessWarn('[provider-setup-status] Cursor read failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      continue;
    }
    const generation = beginRead(provider);
    try {
      const read = await READERS[provider]();
      if (storeRead(provider, generation, read)) changed = true;
    } catch (error) {
      logMainProcessWarn('[provider-setup-status] provider read failed', {
        provider,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  refreshedAt = Date.now();
  if (changed) publishProviderSetupProjections();
  await cursorRead;
  return changed;
}

let publishedCursorKey: string | undefined;
let cursorPublishes = 0;

function cursorKey(): string {
  return JSON.stringify([
    facts.get('cursor') ?? null,
    peekCursorRuntimeAvailability() ?? null,
    peekCursorSignInRequired(),
  ]);
}

function publishCursorIfMoved(): boolean {
  if (!primed || cursorKey() === publishedCursorKey) return false;
  publishProviderSetupProjections();
  return true;
}

function cursorFactsOf(outcome: CursorReadOutcome): ProviderSetupFacts {
  if (!outcome.ok) return { supported: true, enabled: 'unreadable' };
  return {
    supported: outcome.status.supported,
    installed: outcome.status.installed,
    enabled: outcome.fromDaemon ? outcome.status.enabled : 'unreadable',
  };
}

let committingCursorReads = false;
function commitCursorReads(): void {
  if (committingCursorReads) return;
  committingCursorReads = true;
  onCursorReadCommitted((outcome) => {
    const read = cursorFactsOf(outcome);
    if (!sameFacts(facts.get('cursor'), read))
      facts = new Map(facts).set('cursor', read);
    publishCursorIfMoved();
  });
  onCursorSignInRequiredChanged(() => {
    publishCursorIfMoved();
  });
}

export async function refreshCursorSetupFacts(): Promise<boolean> {
  commitCursorReads();
  const before = cursorPublishes;
  const unsupported = await readCursorFacts();
  if (unsupported && !sameFacts(facts.get('cursor'), unsupported)) {
    facts = new Map(facts).set('cursor', unsupported);
    publishCursorIfMoved();
  }
  return cursorPublishes !== before;
}

export function publishCursorReadinessIfChanged(): void {
  commitCursorReads();
  publishCursorIfMoved();
}

export async function refreshProviderSetupFacts(options?: {
  readonly fresh?: boolean;
}): Promise<boolean> {
  commitCursorReads();
  observeCatalog();
  if (options?.fresh === true && refreshing) {
    const older = refreshing;
    await older.catch(() => false);
    if (refreshing !== undefined && refreshing !== older) return refreshing;
  }
  refreshedAt = Date.now();
  catalogChanged = false;
  if (refreshing) return refreshing;
  const read = readFacts().finally(() => {
    if (refreshing === read) refreshing = undefined;
  });
  refreshing = read;
  return read;
}

async function readPlatformFacts(): Promise<void> {
  const [antigravity, cursor, copilot, opencode] = await Promise.all([
    import('@canopy/desktop-shared/node/antigravity/runtime-artifacts'),
    import('@canopy/desktop-shared/node/cursor/runtime-metadata'),
    import('@canopy/desktop-shared/node/copilot/runtime-metadata'),
    import('@canopy/desktop-shared/node/opencode/runtime-metadata'),
  ]);
  const pinned: Readonly<Record<RemoteControlManagedProvider, boolean>> = {
    antigravity: antigravity.getAntigravityRuntimeArtifact() !== undefined,
    cursor: cursor.getCursorRuntimeArtifact() !== undefined,
    copilot: copilot.getCopilotRuntimeArtifact() !== undefined,
    opencode: opencode.getOpenCodeRuntimeArtifact() !== undefined,
  };
  const next = new Map(facts);
  for (const provider of REMOTE_CONTROL_MANAGED_PROVIDERS)
    if (!next.has(provider))
      next.set(provider, { supported: pinned[provider] });
  facts = next;
}

export async function primeProviderSetupFacts(): Promise<void> {
  if (primed) return;
  commitCursorReads();
  primed = true;
  try {
    await readPlatformFacts();
  } catch (error) {
    logMainProcessWarn('[provider-setup-status] platform read failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  void refreshProviderSetupFacts();
}

export function resetProviderSetupFactsForTesting(): void {
  facts = new Map();
  refreshedAt = 0;
  catalogChanged = false;
  refreshing = undefined;
  observingCatalog = false;
  primed = false;
  readGenerations.clear();
  publishedCursorKey = undefined;
}
