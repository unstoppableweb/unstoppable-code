// ---------------------------------------------------------------------------
// Core daemon composition for `core.slack.interestTerms.*` (CAN-9910):
// wires the Slack interest profile sync, Slack tab list/remove handlers, and
// relevance terms snapshot to the daemon's own authorities:
// - single block list (`createSlackInterestBlockList`)
// - feature flag evaluator (`core.featureFlag`)
// - preferences document (`core.config.document`, or read-only config service
//   in split-worker mode)
// - W5 workspace/worktree record readers & commit events
// - Linear token vault family (`LINEAR_TOKEN_FAMILY_ROW`) + egress policy
// - live Labs Bots gate + Bot registry store
// - Cloud account custody (`cloudAccount`) + web-core JSON-RPC
//   (`core.slack.interestProfile.put`)
// ---------------------------------------------------------------------------

import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  botArchiveLifecycle,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  withCloudAccountRejection,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { FeatureFlagEvaluator } from '@canopy/core-runtime/node/feature-flag';
import type { LabsExperimentsService } from '@canopy/core-runtime/node/labs';
import {
  LINEAR_GRAPHQL_ENDPOINT,
  readLinearAssignedIssues,
} from '@canopy/core-runtime/node/linear';
import type { SlackInterestBlockListService } from '@canopy/core-runtime/node/slack-interest/block-list';
import type {
  SlackInterestListening,
  SlackInterestPushOutcome,
  SlackInterestSync,
} from '@canopy/core-runtime/node/slack-interest/profile-sync';
import { createCoreSlackInterestTermsModule } from '@canopy/core-runtime/node/slack-interest/terms-module';
import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import type { W5CommitEventSource } from '@canopy/core-runtime/node/w5/commit-events';
import { w5CommitLogLocation } from '@canopy/core-runtime/node/w5/commit-log/data-root';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_INVALIDATED_EVENT,
  SLACK_INTEREST_PROFILE_ERROR_CODES,
  SlackInterestProfilePutResultSchema,
  type SlackInterestTerm,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  MESSAGING_CHANNEL_FLAG_KEYS,
  messagingChannelListening,
} from '@canopy/protocol/messaging-channels';
import {
  callWebCoreJsonRpc,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
  type DaemonCatalogCloudFence,
} from './catalog-mcp-curated';
import type { DaemonEgressPolicy } from './egress-policy';
import { readFencedCloudCredentials } from './integration-shared-connections';
import type { DaemonPreferenceDocument } from './preferences';

declare const __CANOPY_E2E__: boolean | undefined;

const PUT_OPERATION = 'core.slack.interestProfile.put' as const;
const CALL_TIMEOUT_MS = 20_000;
const OPEN_PULL_REQUESTS_MAX = 100;
const UTF8_DECODER = new TextDecoder('utf-8');
const PREFERENCES_PRIMARY_FILE = 'preferences.json';
const PREFERENCES_GENERATION_FILE = 'preferences.generation.json';
const SLACK_CONSENT_PREFERENCE_KEYS = new Set([
  'messagingChannelRequestsEnabled',
  'slackOrchestratorRequestsEnabled',
]);

function readFileStamp(filePath: string): string | null {
  try {
    const info = statSync(filePath, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (info === undefined) return 'absent';
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return null;
  }
}

function journalHeadKey(
  head: {
    readonly daemonEpoch: string;
    readonly sequence: number;
  } | null,
): string {
  return head === null ? 'empty' : `${head.daemonEpoch}:${head.sequence}`;
}

function readPreferencesDiskStamp(dataRoot: string): string | null {
  const primary = readFileStamp(join(dataRoot, PREFERENCES_PRIMARY_FILE));
  const generation = readFileStamp(join(dataRoot, PREFERENCES_GENERATION_FILE));
  if (primary === null || generation === null) return null;
  return `${primary}|${generation}`;
}

class WithheldBeforeDispatchError extends Error {
  constructor() {
    super('Slack interest profile withheld before dispatch.');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const normHost = (host: string): string =>
  host
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[(.*)\]$/, '$1');

async function isBlockedByEgress(
  endpoint: string,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): Promise<boolean> {
  if (egressPolicy.profile === 'default') return false;
  let host: string;
  try {
    host = normHost(new URL(endpoint).hostname);
  } catch {
    return true;
  }
  if (!host) return true;
  try {
    const raw = await readFile(join(dataRoot, 'local-only.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.allowedHosts)) {
      return true;
    }
    const allowed = new Set(
      parsed.allowedHosts
        .filter(
          (entry): entry is string =>
            typeof entry === 'string' && !/[*/:@\s]/.test(entry.trim()),
        )
        .map(normHost),
    );
    return !allowed.has(host);
  } catch {
    return true;
  }
}

function touchesSlackConsentPreference(payload: unknown): boolean {
  if (!isPlainRecord(payload) || !Array.isArray(payload.keys)) {
    return true;
  }
  return payload.keys.some(
    (key) => typeof key === 'string' && SLACK_CONSENT_PREFERENCE_KEYS.has(key),
  );
}

export interface DaemonSlackInterestTermsTestingOptions {
  readonly featureFlags?: Pick<
    FeatureFlagEvaluator,
    'isEnabled' | 'onSnapshotChanged'
  >;
  readonly linearFetch?: typeof fetch;
  readonly linearEndpoint?: string;
  readonly webCoreFetch?: typeof fetch;
  readonly now?: () => number;
  readonly setTimeout?: (
    callback: () => void,
    ms: number,
  ) => { cancel(): void };
}

export interface DaemonSlackInterestPreferences {
  readonly readTyped: DaemonPreferenceDocument['readTyped'];
  readonly commitEvents?: Pick<
    DaemonPreferenceDocument['commitEvents'],
    'journal'
  >;
}

export interface DaemonSlackInterestTermsOptions {
  readonly dataRoot: string;
  readonly blockList: SlackInterestBlockListService;
  readonly featureFlags: Pick<
    FeatureFlagEvaluator,
    'isEnabled' | 'onSnapshotChanged'
  >;
  readonly labs: Pick<
    LabsExperimentsService,
    'isExperimentEnabled' | 'onSnapshotChanged'
  >;
  readonly botsStore: Pick<
    BotRegistryStore,
    'loadForRead' | 'snapshot' | 'onCommitted'
  >;
  readonly getPreferences: () => DaemonSlackInterestPreferences;
  readonly getW5Events: () => Pick<W5CommitEventSource, 'observe'> | undefined;
  readonly linearCredentials: Pick<VaultFamilyAuthority, 'resolve'>;
  readonly cloudAccount?: DaemonCloudAccountServices;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly buildVersion: string;
  readonly touchLease?: (leaseId: string) => void;
  readonly log: (message: string, meta: Record<string, unknown>) => void;
  readonly testing?: DaemonSlackInterestTermsTestingOptions;
}

export interface DaemonSlackInterestTermsResult {
  readonly module: RuntimeModule;
  readonly getSync: () => SlackInterestSync | null;
}

export function createDaemonSlackInterestTerms(
  options: DaemonSlackInterestTermsOptions,
): DaemonSlackInterestTermsResult {
  const localOnly = options.egressPolicy.profile === 'local-only';
  const slackFlag = MESSAGING_CHANNEL_FLAG_KEYS.slack;
  const e2eLinearEndpoint =
    typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_LINEAR_API_BASE_URL?.trim()
      : undefined;
  const linearEndpoint =
    options.testing?.linearEndpoint ??
    (e2eLinearEndpoint || LINEAR_GRAPHQL_ENDPOINT);
  const linearFetch = options.testing?.linearFetch ?? globalThis.fetch;

  const { root: workspacesRoot } = w5CommitLogLocation(options.dataRoot);
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(() => undefined);
  const manifestReader = readers.manifest();
  const worktreesReader = readers.worktrees((row) => row);

  const featureFlags = options.testing?.featureFlags ?? options.featureFlags;
  const offered = (): boolean => {
    if (localOnly || slackFlag === undefined) return false;
    return featureFlags.isEnabled(slackFlag);
  };

  const listeningState = async (): Promise<SlackInterestListening> => {
    const document = options.getPreferences();
    const read = await document.readTyped();
    if (read.authority === 'unreadable') return 'never';
    const { preferences } = read;
    if (offered() && messagingChannelListening(preferences, 'slack')) {
      return 'on';
    }
    return preferences.messagingChannelRequestsEnabled.slack === undefined &&
      !preferences.slackOrchestratorRequestsEnabled
      ? 'never'
      : 'off';
  };

  const readAccount = async (): Promise<string | null | undefined> => {
    if (localOnly || !options.cloudAccount || !options.cloud) return null;
    const read = await options.cloudAccount.authority.read();
    if (read.kind !== 'ok') return undefined;
    if (
      !hasCloudAccountCredential(read.record) ||
      isGuestCloudAccount(read.record) ||
      read.sessionExpired ||
      read.credentialRefused === true
    ) {
      return null;
    }
    return read.record.accountId || undefined;
  };

  const pushProfile = async (
    terms: readonly SlackInterestTerm[],
    account: string,
    canShare: () => boolean,
    stopSignal: AbortSignal,
  ): Promise<SlackInterestPushOutcome> => {
    if (
      localOnly ||
      !options.cloudAccount ||
      !options.cloud ||
      stopSignal.aborted ||
      !canShare() ||
      (terms.length > 0 && !offered())
    ) {
      return 'unavailable';
    }
    const credentials = await readFencedCloudCredentials(
      options.cloudAccount.authority,
    ).catch(() => null);
    if (!credentials) return 'unavailable';

    const document = options.getPreferences();
    const journal = document.commitEvents?.journal;
    const consentAbort = new AbortController();
    let consentInvalidated = false;
    let optedOut = false;
    let fencedJournalHead: string | null = null;
    let fencedDiskStamp: string | null = null;
    let dispatchingPut = false;
    let putSent = false;
    let withheldBeforeDispatch = false;
    let consentFenceReleased = false;

    const onStop = (): void => {
      consentAbort.abort();
    };
    if (stopSignal.aborted) {
      consentAbort.abort();
    } else {
      stopSignal.addEventListener('abort', onStop, { once: true });
    }
    const offFeatureFlags =
      terms.length > 0
        ? featureFlags.onSnapshotChanged(() => {
            if (!offered()) {
              optedOut = true;
              consentInvalidated = true;
              if (!putSent) consentAbort.abort();
            }
          })
        : null;
    const journalSub =
      terms.length > 0 && journal
        ? journal.subscribe(journal.head(), (entry) => {
            if (
              entry.event.name === CORE_CONFIG_INVALIDATED_EVENT ||
              (entry.event.name === CORE_CONFIG_COMMITTED_EVENT &&
                touchesSlackConsentPreference(entry.event.payload))
            ) {
              consentInvalidated = true;
              if (!putSent) consentAbort.abort();
            }
          })
        : null;
    if (journalSub !== null && journalSub.kind !== 'subscribed') {
      consentInvalidated = true;
      consentAbort.abort();
    }
    const releaseConsentFence = (): void => {
      if (consentFenceReleased) return;
      consentFenceReleased = true;
      stopSignal.removeEventListener('abort', onStop);
      offFeatureFlags?.();
      if (journalSub?.kind === 'subscribed') {
        journalSub.unsubscribe();
      }
    };

    const readConsentUnderFence = async (): Promise<boolean> => {
      if (terms.length === 0) {
        return (
          !stopSignal.aborted && !consentAbort.signal.aborted && canShare()
        );
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (
          stopSignal.aborted ||
          consentAbort.signal.aborted ||
          consentInvalidated ||
          !canShare() ||
          !offered()
        ) {
          if (!offered()) optedOut = true;
          return false;
        }
        const journalHeadBefore = journal
          ? journalHeadKey(journal.head())
          : null;
        const diskStampBefore = readPreferencesDiskStamp(options.dataRoot);
        if (diskStampBefore === null) {
          return false;
        }
        const state = await listeningState();
        if (state !== 'on') {
          optedOut = true;
          return false;
        }
        if (
          stopSignal.aborted ||
          consentAbort.signal.aborted ||
          consentInvalidated ||
          !canShare() ||
          !offered()
        ) {
          if (!offered()) optedOut = true;
          return false;
        }
        if (journal && journalHeadKey(journal.head()) !== journalHeadBefore) {
          consentInvalidated = true;
          return false;
        }
        const diskStampAfter = readPreferencesDiskStamp(options.dataRoot);
        if (diskStampAfter === null) {
          return false;
        }
        if (diskStampAfter !== diskStampBefore) {
          // preferences.json changed on disk while readTyped() was in flight:
          // discard the pre-change snapshot and re-read once; fail closed if
          // it keeps moving or flipped to opted out.
          continue;
        }
        fencedJournalHead = journalHeadBefore;
        fencedDiskStamp = diskStampAfter;
        return true;
      }
      return false;
    };

    const isFenceCurrentSync = (): boolean => {
      if (
        stopSignal.aborted ||
        consentAbort.signal.aborted ||
        consentInvalidated ||
        !canShare()
      ) {
        return false;
      }
      if (terms.length === 0) return true;
      if (!offered()) {
        optedOut = true;
        return false;
      }
      if (
        journal &&
        (fencedJournalHead === null ||
          journalHeadKey(journal.head()) !== fencedJournalHead)
      ) {
        consentInvalidated = true;
        return false;
      }
      if (fencedDiskStamp === null) return false;
      const currentStamp = readPreferencesDiskStamp(options.dataRoot);
      return currentStamp !== null && currentStamp === fencedDiskStamp;
    };

    const combinedFence: DaemonCatalogCloudFence = {
      credentialGeneration: credentials.fence?.credentialGeneration ?? 0,
      // Keep the transport fence tied to cloud custody only so consent aborts
      // still let callWebCoreJsonRpc run its connection teardown DELETE and
      // never cancel an already-dispatched PUT before it settles on the server.
      signal: credentials.fence ? credentials.fence.signal : stopSignal,
      revalidate: async (): Promise<boolean> => {
        if (
          stopSignal.aborted ||
          consentAbort.signal.aborted ||
          consentInvalidated ||
          !canShare()
        ) {
          return false;
        }
        if (credentials.fence && !(await credentials.fence.revalidate())) {
          return false;
        }
        // Re-check consent under the fence immediately before dispatch (and
        // again after the PUT reply settles).
        if (terms.length > 0 && !(await readConsentUnderFence())) {
          return false;
        }
        return isFenceCurrentSync();
      },
      release: (): void => {
        releaseConsentFence();
        credentials.fence?.release();
      },
    };

    try {
      if (
        credentials.accountId !== account ||
        stopSignal.aborted ||
        !canShare()
      ) {
        return 'unavailable';
      }
      // Read consent once under the fence before opening the web-core exchange.
      if (terms.length > 0 && !(await readConsentUnderFence())) {
        return 'unavailable';
      }
      const baseFetch = options.testing?.webCoreFetch ?? globalThis.fetch;
      const rejectedFetch = withCloudAccountRejection(
        options.cloudAccount.authority,
        baseFetch,
      );
      const fetcher: typeof fetch = (input, init) => {
        const httpMethod = (init?.method ?? 'GET').toUpperCase();
        const isTeardown = httpMethod === 'DELETE';
        const isPutPost =
          dispatchingPut && !isTeardown && httpMethod === 'POST';
        if (!isTeardown) {
          // Synchronous zero-await fence check right before dispatch: never
          // re-read preferences asynchronously after canShare().
          if (init?.signal?.aborted || !isFenceCurrentSync()) {
            withheldBeforeDispatch = true;
            if (!isPutPost) consentAbort.abort();
            return Promise.reject(new WithheldBeforeDispatchError());
          }
        }
        // Abort pre-PUT handshake requests immediately on opt-out, but once
        // the PUT POST is on the wire let it settle (bounded by timeout and
        // stopSignal) so a subsequent empty clear never races ahead of it.
        const activeSignals: AbortSignal[] = [];
        if (init?.signal) activeSignals.push(init.signal);
        if (!isTeardown) {
          activeSignals.push(stopSignal);
          if (!isPutPost) activeSignals.push(consentAbort.signal);
        }
        const combinedSignal =
          activeSignals.length > 1
            ? AbortSignal.any(activeSignals)
            : activeSignals[0];
        if (isPutPost) {
          putSent = true;
        }
        return rejectedFetch(
          input,
          combinedSignal ? { ...init, signal: combinedSignal } : init,
        );
      };
      const raw = await callWebCoreJsonRpc({
        cloud: options.cloud,
        credentials: {
          ...credentials,
          fence: combinedFence,
        },
        method: PUT_OPERATION,
        params: { terms: [...terms] },
        fetcher,
        teardownTimeoutMs: WEB_CORE_TEARDOWN_TIMEOUT_MS,
        clientVersion: options.buildVersion,
        clientName: 'canopy-desktop-slack-interest',
        timeoutMs: CALL_TIMEOUT_MS,
        idempotency: 'none',
        onDispatch: (): void => {
          if (!isFenceCurrentSync()) {
            withheldBeforeDispatch = true;
            throw new WithheldBeforeDispatchError();
          }
          dispatchingPut = true;
        },
      });
      SlackInterestProfilePutResultSchema.parse(raw);
      return 'stored';
    } catch (error) {
      if (
        !putSent &&
        (withheldBeforeDispatch ||
          optedOut ||
          consentInvalidated ||
          consentAbort.signal.aborted ||
          error instanceof WithheldBeforeDispatchError ||
          stopSignal.aborted)
      ) {
        return 'unavailable';
      }
      if (error instanceof CanopyOperationError) {
        if (error.payload.code === SLACK_INTEREST_PROFILE_ERROR_CODES.notLinked)
          return 'not_linked';
        if (
          !putSent &&
          (error.payload.kind === 'capability_unavailable' ||
            error.payload.kind === 'unauthenticated')
        ) {
          return 'unavailable';
        }
      }
      return 'failed';
    } finally {
      releaseConsentFence();
      releaseFence(combinedFence);
    }
  };

  const sources = {
    projects: async (): Promise<
      readonly { readonly name: string; readonly repos: readonly string[] }[]
    > => {
      const indexRead = await indexReader.read();
      if (indexRead.authority === 'unreadable') {
        throw new Error('Workspace index unreadable.');
      }
      return Promise.all(
        indexRead.entries.map(async (entry) => {
          if (entry.type !== 'multi-repo') {
            return { name: entry.name, repos: [] };
          }
          try {
            const manifest = await manifestReader.read(entry.id);
            if (
              manifest.authority !== 'ok' ||
              !isPlainRecord(manifest.document)
            )
              return { name: entry.name, repos: [] };
            const rawRepos = manifest.document.repos;
            const repos = Array.isArray(rawRepos)
              ? rawRepos
                  .filter(
                    (
                      repo,
                    ): repo is {
                      readonly id: string;
                      readonly name: string;
                      readonly repoPath: string;
                    } =>
                      isPlainRecord(repo) &&
                      typeof repo.id === 'string' &&
                      typeof repo.name === 'string' &&
                      typeof repo.repoPath === 'string',
                  )
                  .map((repo) => repo.name)
              : [];
            return { name: entry.name, repos };
          } catch {
            return { name: entry.name, repos: [] };
          }
        }),
      );
    },
    openPullRequests: async (): Promise<
      readonly { readonly number: number; readonly title: string }[]
    > => {
      const indexRead = await indexReader.read();
      if (indexRead.authority === 'unreadable') {
        throw new Error('Workspace index unreadable.');
      }
      const open: { number: number; title: string }[] = [];
      for (const entry of indexRead.entries) {
        if (entry.type === 'cowork') continue;
        let read: Awaited<ReturnType<typeof worktreesReader.read>>;
        try {
          read = await worktreesReader.read(entry.id);
        } catch {
          continue;
        }
        if (read.authority !== 'ok') continue;
        for (const worktree of read.worktrees) {
          const prStatus = isPlainRecord(worktree)
            ? worktree.lastKnownPrStatus
            : null;
          const repos =
            isPlainRecord(prStatus) && Array.isArray(prStatus.repos)
              ? prStatus.repos
              : [];
          for (const repo of repos) {
            const status = isPlainRecord(repo) ? repo.status : null;
            if (!isPlainRecord(status)) continue;
            if (status.state !== 'open' && status.state !== 'draft') continue;
            if (
              typeof status.prNumber !== 'number' ||
              typeof status.title !== 'string'
            ) {
              continue;
            }
            open.push({ number: status.prNumber, title: status.title });
            if (open.length === OPEN_PULL_REQUESTS_MAX) return open;
          }
        }
      }
      return open;
    },
    assignedIssues: async (
      signal?: AbortSignal,
    ): Promise<
      readonly { readonly identifier: string; readonly title: string }[]
    > => {
      if (signal?.aborted) {
        throw new Error('Linear read aborted.');
      }
      const resolved = await options.linearCredentials.resolve(
        VAULT_FAMILY_EXECUTION_PURPOSE,
      );
      if (resolved.kind === 'absent') return [];
      if (resolved.kind === 'blocked') {
        throw new Error('Linear credentials unavailable.');
      }
      let request: Promise<
        readonly { readonly identifier: string; readonly title: string }[]
      > | null = null;
      try {
        if (signal?.aborted) {
          throw new Error('Linear read aborted.');
        }
        if (
          await isBlockedByEgress(
            linearEndpoint,
            options.dataRoot,
            options.egressPolicy,
          )
        ) {
          throw new Error('Linear egress blocked by local-only policy.');
        }
        if (signal?.aborted) {
          throw new Error('Linear read aborted.');
        }
        const timeoutSignal = AbortSignal.timeout(CALL_TIMEOUT_MS);
        const combinedSignal = signal
          ? AbortSignal.any([signal, timeoutSignal])
          : timeoutSignal;
        const admitted = await resolved.admit(() => {
          if (signal?.aborted) {
            throw new Error('Linear read aborted.');
          }
          const token = UTF8_DECODER.decode(resolved.material).trim();
          if (token === '') return null;
          return readLinearAssignedIssues(token, {
            send: linearFetch,
            endpoint: linearEndpoint,
            signal: combinedSignal,
          });
        });
        if (admitted.kind !== 'admitted') {
          throw new Error('Linear credentials changed before dispatch.');
        }
        request = admitted.value;
      } finally {
        resolved.material.fill(0);
      }
      if (request === null) return [];
      const issues = await request;
      if (signal?.aborted) {
        throw new Error('Linear read aborted.');
      }
      const stillCurrent = await resolved.admit(() => true);
      if (stillCurrent.kind !== 'admitted') {
        throw new Error('Linear credentials changed during read.');
      }
      return issues;
    },
    bots: async (): Promise<
      readonly {
        readonly botId: string;
        readonly name: string;
        readonly description: string | null;
      }[]
    > => {
      if (!options.labs.isExperimentEnabled(BOTS_EXPERIMENT_ID)) return [];
      await options.botsStore.loadForRead();
      if (!options.labs.isExperimentEnabled(BOTS_EXPERIMENT_ID)) return [];
      return options.botsStore
        .snapshot()
        .filter(
          (record) =>
            record.botId !== APP_ADVISOR_BOT_ID &&
            record.deletedAt === null &&
            botArchiveLifecycle(record) === 'active',
        )
        .map((record) => ({
          botId: record.botId,
          name: record.name,
          description: record.description,
        }));
    },
  };

  return createCoreSlackInterestTermsModule({
    blockList: options.blockList,
    sources,
    offered,
    listeningState,
    account: readAccount,
    push: pushProfile,
    ...(options.touchLease && { touchLease: options.touchLease }),
    ...(options.testing?.now && { now: options.testing.now }),
    ...(options.testing?.setTimeout && {
      setTimeout: options.testing.setTimeout,
    }),
    log: options.log,
    subscribeSources: ({ request, accountChanged, consentChanged }) => {
      const unsubscribes: (() => void)[] = [];
      let lastOffered = offered();
      unsubscribes.push(
        featureFlags.onSnapshotChanged(() => {
          const next = offered();
          if (next !== lastOffered) {
            lastOffered = next;
            consentChanged(!next);
          }
        }),
      );
      let lastBotsEnabled =
        options.labs.isExperimentEnabled(BOTS_EXPERIMENT_ID);
      unsubscribes.push(
        options.labs.onSnapshotChanged(() => {
          const next = options.labs.isExperimentEnabled(BOTS_EXPERIMENT_ID);
          if (next !== lastBotsEnabled) {
            lastBotsEnabled = next;
            request();
          }
        }),
      );
      unsubscribes.push(
        options.botsStore.onCommitted(() => {
          request();
        }),
      );
      const w5Events = options.getW5Events();
      if (w5Events) {
        unsubscribes.push(
          w5Events.observe((observation) => {
            if (
              observation.kind === 'invalidated' ||
              observation.outcome.status === 'applied'
            ) {
              request();
            }
          }),
        );
      }
      const document = options.getPreferences();
      const journal = document.commitEvents?.journal;
      if (journal) {
        const sub = journal.subscribe(journal.head(), (entry) => {
          if (entry.event.name === CORE_CONFIG_INVALIDATED_EVENT) {
            consentChanged(true);
            return;
          }
          if (
            entry.event.name === CORE_CONFIG_COMMITTED_EVENT &&
            touchesSlackConsentPreference(entry.event.payload)
          ) {
            // Bump consentGeneration synchronously before the commit returns so
            // any in-flight build or web-core handshake withholds immediately.
            consentChanged(true);
          }
        });
        if (sub.kind === 'subscribed') {
          unsubscribes.push(() => sub.unsubscribe());
        }
      }
      if (options.cloudAccount) {
        unsubscribes.push(
          options.cloudAccount.authority.onAccountChanged(() => {
            accountChanged();
          }),
        );
        const offCustody =
          options.cloudAccount.authority.onCustodyInvalidated?.(() => {
            accountChanged();
          });
        if (offCustody) {
          unsubscribes.push(offCustody);
        }
      }
      return (): void => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
  });
}
