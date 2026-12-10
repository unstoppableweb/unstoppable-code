/**
 * Main's wiring for adding a shared Bot (CAN-9527): the cloud reads, the
 * install gate and Bot settings behind `import-shared-bot.ts`. It reads no
 * plugin catalog and installs nothing (Rules M and N). Loaded on first use,
 * off the startup path.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { checkSharedBotDocumentInstallable } from '@canopy/pipeline-interop/shared-bot-installable';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { SharedBotSource } from '@canopy/desktop-shared/lib/bot-share';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
} from '../../canopy-cloud/client';
import { getCanopyCloudBaseUrl } from '../../canopy-cloud/config';
import { getPublicBotShareSnapshot } from '../../canopy-cloud/public-share-client';
import { reportShareHandoffEvent } from '../../canopy-cloud/share-handoff-events';
import {
  loadCanopyCloudAccount,
  withCanopyCloudAccountFence,
} from '../../lib/canopy-cloud-account-store';
import { writeStoreFileDurably } from '../../lib/durable-store-write';
import { getBotImportsPendingFilePath } from '../../lib/paths';
import { isErrnoException, isRecord } from '../../lib/type-guards';
import { readBotSettingsForArchive, updateBotSettings } from '../bot-settings';
import { isBotsExperimentEnabled } from '../gate';
import { readVisibleBots } from '../visibility';
import { botShareClient } from './bot-share-client';
import {
  createSharedBotImporter,
  type FetchedSharedBot,
  type PendingImport,
  type PendingImportStore,
  type SharedBotImportDependencies,
  type SharedBotImporter,
  sharedBotCloudId,
} from './import-shared-bot';

/**
 * A person's credential, never a guest's (Sergii, 2026-12-07), and its
 * account: the cloud origin and account id, or a digest of the key when the
 * account is not known yet. Both come from one read of the saved account, so
 * a Team or Organization read is checked against the account whose
 * credential made it (Rule I). The same identity as S3's
 * `credentialIdentity` over a `CanopyCloudCredentialContext` (CAN-9525),
 * which replaces this read when S3 lands here.
 */
async function personCredential(): Promise<{
  readonly context: CanopyCloudCredentialContext;
  readonly account: string;
} | null> {
  const entry = await loadCanopyCloudAccount();
  if (entry === null || isGuestAccount(entry)) return null;
  const apiKey = entry.apiKey.trim();
  if (apiKey.length === 0) return null;
  let baseUrl: string;
  try {
    baseUrl = getCanopyCloudBaseUrl();
  } catch {
    return null;
  }
  const accountId = entry.account?.id.trim() ?? '';
  return {
    context: { baseUrl, apiKey: entry.apiKey },
    account: `${baseUrl}\u0000${
      accountId === ''
        ? `key:${createHash('sha256').update(apiKey).digest('hex')}`
        : `account:${accountId}`
    }`,
  };
}

async function currentPersonAccount(): Promise<string | null> {
  return (await personCredential())?.account ?? null;
}

/**
 * Rule O and Rule I: the install beacon goes out with the credential of the
 * account the Add started as, and only while that account is signed in.
 * After a switch nothing is counted: the Bot and its access are unaffected.
 */
const reportInstalled: SharedBotImportDependencies['reportInstalled'] = async ({
  source,
  audience,
  account,
}) => {
  const credential = await personCredential();
  if (credential === null || credential.account !== account) return;
  await reportShareHandoffEvent(
    {
      entity: 'bot',
      // Rule K: the cloud Bot's one id, whichever link or audience.
      externalId: sharedBotCloudId(source),
      eventType: 'INSTALLED',
      audience,
    },
    credential.context,
  );
};

async function fetchSharedBot(
  source: SharedBotSource,
): Promise<FetchedSharedBot> {
  if (source.kind === 'public') {
    const snapshot = await getPublicBotShareSnapshot(source.externalId);
    return {
      // Rule K: the snapshot names the Bot's id, whichever id the link had.
      source: { kind: 'public', externalId: snapshot.externalId },
      document: snapshot.bot,
      contentHash: snapshot.contentHash,
      authorUsername: snapshot.authorUsername,
      reader: null,
    };
  }
  // Rule I: the credential captured here makes the read, and its account is
  // the reader the importer checks; a switch meanwhile can't swap it.
  const credential = await personCredential();
  if (credential === null)
    throw new CanopyCloudClientError(
      'missing-api-key',
      'Log in to read this shared Bot.',
    );
  // A Team or Organization share names its creator, not a public profile.
  const detail = await botShareClient.get(
    source.sharedBotId,
    credential.context,
  );
  return {
    // Rule K: the cloud reads a Team or Organization share by its Bot id
    // only, so the link's id already is the canonical cloud Bot id.
    source,
    document: detail.bot,
    contentHash: detail.contentHash,
    authorUsername: null,
    reader: credential.account,
  };
}

/**
 * A record this version can't read is dropped: the next Add starts over.
 * Rule W′: a record from before the content baseline (it carries only the
 * per-process `instructionsRevision`) resumes with no baseline, so the next
 * Add reads one now and writes the shared instructions; it never skips them.
 */
function readPendingImport(value: unknown): PendingImport | null {
  if (!isRecord(value)) return null;
  const {
    importKey,
    attempt,
    contentHash,
    accountDigest,
    botId,
    provenanceChecked,
    instructionsBaseline = null,
    instructionsSaved,
  } = value;
  if (
    typeof importKey !== 'string' ||
    typeof attempt !== 'number' ||
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    typeof contentHash !== 'string' ||
    typeof accountDigest !== 'string' ||
    typeof provenanceChecked !== 'boolean' ||
    (instructionsBaseline !== null &&
      typeof instructionsBaseline !== 'string') ||
    typeof instructionsSaved !== 'boolean' ||
    (botId !== null && (typeof botId !== 'string' || !isBotId(botId)))
  )
    return null;
  return {
    importKey,
    attempt,
    contentHash,
    accountDigest,
    botId,
    provenanceChecked,
    instructionsBaseline,
    instructionsSaved,
  };
}

async function readPendingImports(): Promise<Record<string, PendingImport>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(getBotImportsPendingFilePath(), 'utf8'));
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return {};
    // An unreadable file must not block every later Add.
    if (error instanceof SyntaxError) return {};
    throw error;
  }
  const imports: Record<string, PendingImport> = {};
  if (isRecord(raw) && isRecord(raw.imports))
    for (const [shareKey, value] of Object.entries(raw.imports)) {
      const pending = readPendingImport(value);
      if (pending !== null) imports[shareKey] = pending;
    }
  return imports;
}

/** One writer: each change reads, edits and installs the file in turn. */
let pendingWrites: Promise<unknown> = Promise.resolve();
function changePendingImports(
  edit: (imports: Record<string, PendingImport>) => void,
): Promise<void> {
  const run = async (): Promise<void> => {
    const imports = await readPendingImports();
    edit(imports);
    await writeStoreFileDurably(
      getBotImportsPendingFilePath(),
      `${JSON.stringify({ version: 1, imports }, null, 2)}\n`,
      // Owner-only, as storage-ownership.yaml declares for this store.
      { mode: 0o600 },
    );
  };
  const next = pendingWrites.then(run, run);
  pendingWrites = next.catch(() => undefined);
  return next;
}

const pendingImports: PendingImportStore = {
  get: async (shareKey) => (await readPendingImports())[shareKey] ?? null,
  put: (shareKey, pending) =>
    changePendingImports((imports) => {
      imports[shareKey] = pending;
    }),
  remove: (shareKey) =>
    changePendingImports((imports) => {
      delete imports[shareKey];
    }),
};

/**
 * Rule P: an archived Bot is not resumed. Its writes would throw, so the
 * import starts over under a new key instead of failing on every Add.
 */
async function botResumable(botId: BotId): Promise<boolean> {
  return (await readVisibleBots()).some(
    (bot) => bot.botId === botId && bot.archive === undefined,
  );
}

/**
 * Rule A: archived copies too, read with the archive-safe reader. A Bot
 * whose provenance can't be read rejects the whole check: it may be a copy.
 * The read is strict, so a malformed settings file or `installedFrom`
 * rejects too instead of reading as no provenance; a missing file is still
 * defaults.
 */
export async function listInstalledFrom(): Promise<
  Array<{ botId: BotId; source: SharedBotSource; archived: boolean }>
> {
  const copies: Array<{
    botId: BotId;
    source: SharedBotSource;
    archived: boolean;
  }> = [];
  for (const bot of await readVisibleBots()) {
    if (bot.kind !== 'custom' || bot.botId === APP_ADVISOR_BOT_ID) continue;
    const { installedFrom } = await readBotSettingsForArchive(bot.botId, {
      strictRead: true,
      strictProvenance: true,
    });
    if (installedFrom !== null)
      copies.push({
        botId: bot.botId,
        source: installedFrom.source,
        archived: bot.archive !== undefined,
      });
  }
  return copies;
}

export function createMainSharedBotImporter(
  person: Pick<
    SharedBotImportDependencies,
    'createBot' | 'readInstructions' | 'saveInstructions' | 'flushInstructions'
  >,
): SharedBotImporter {
  return createSharedBotImporter({
    isEnabled: isBotsExperimentEnabled,
    currentAccount: currentPersonAccount,
    withAccountFence: withCanopyCloudAccountFence,
    pendingImports,
    botResumable,
    fetch: fetchSharedBot,
    // The one install gate (CAN-9523): every inspect, Add and changed
    // re-read goes through `load`, which calls it.
    checkInstallable: checkSharedBotDocumentInstallable,
    listInstalledFrom,
    ...person,
    // Durable (file and folder synced): the pending import is removed only
    // after provenance is on disk, so a power failure can't lose both.
    updateSettings: (botId, patch) =>
      updateBotSettings(botId, patch, { durable: true }),
    reportInstalled,
    now: () => new Date(),
  });
}
