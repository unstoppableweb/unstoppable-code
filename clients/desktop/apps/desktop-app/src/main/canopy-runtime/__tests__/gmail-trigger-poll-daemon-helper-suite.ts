import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
  type WorkerAgentHelperRequestParams,
} from '@canopy/protocol/canopy-core';
import type * as AccountStore from '../../lib/canopy-cloud-account-store';
import type * as GmailTriggerReaderModule from '../../bots/gmail-trigger-reader';
import { releaseMocks } from './release-isolated-mocks';

/*
 * CAN-9909: `gmail_trigger_poll` is in HELPER_DAEMON_KINDS and runs only on
 * core-daemon via `worker.agent.helper.request` on macOS, Linux and Windows.
 * Main has no in-process execution path for it (not even for QR-4 proxy /
 * gateway / AI Credits routes, which refuse typed as own_sign_in).
 */

const TOOL = 'mcp__claude_ai_Gmail__search_threads';
const AFTER = 1_776_000_000;
const OBSERVED_AT = new Date('2026-12-19T20:00:00.000Z');
const ASKED = {
  query: `after:${AFTER} in:inbox -in:sent`,
  pageSize: 25,
  view: 'THREAD_VIEW_SUMMARY',
};
const INIT = {
  type: 'system',
  subtype: 'init',
  permissionMode: 'dontAsk',
  apiKeySource: 'none',
  tools: ['StructuredOutput', TOOL, 'mcp__claude_ai_Slack__list'],
  mcp_servers: [{ name: 'claude.ai Gmail', status: 'connected' }],
};
const CALL = {
  type: 'assistant',
  parent_tool_use_id: null,
  message: {
    id: 'msg-1',
    content: [{ type: 'tool_use', id: 'tu-1', name: TOOL, input: ASKED }],
  },
};
const ANSWER = {
  type: 'user',
  parent_tool_use_id: null,
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tu-1',
        content: JSON.stringify({
          threads: [
            {
              id: 't1',
              messages: [
                {
                  id: 'm1',
                  sender: 'alice@example.com',
                  date: '2026-12-19T19:50:00Z',
                  labelIds: ['INBOX'],
                  subject: 'Hello',
                  snippet: 'Hi there',
                  viewUrl: 'https://mail.google.com/mail/u/0/#inbox/t1',
                },
              ],
            },
          ],
        }),
      },
    ],
  },
};

export function registerGmailTriggerPollDaemonHelperSuite(): void {
  describe('gmail_trigger_poll on worker.agent.helper.request (CAN-9909)', () => {
    const instruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>, unknown?]
    >();
    const ensureOwnerSettlement = jest.fn<Promise<void>, [() => boolean]>();
    const inMain = jest.fn<Promise<unknown>, [Record<string, unknown>]>();
    const logDebug = jest.fn();
    const logWarn = jest.fn();
    let platform: 'darwin' | 'linux' | 'win32' = 'darwin';
    let cloudStoreRead:
      | {
          readonly status: 'ok';
          readonly entry: Record<string, unknown> | null;
        }
      | { readonly status: 'unavailable' } = { status: 'ok', entry: null };
    let resolvedCustodyBinding:
      | { readonly kind: 'signed_out' }
      | {
          readonly kind: 'signed_in';
          readonly routeIdentity: string;
          readonly credentialGeneration: number;
        }
      | undefined = { kind: 'signed_out' };
    let expired = false;
    let deviceReadable = true;
    const commitListeners = new Set<(entry: object | null) => void>();
    let gatewayRouteOk = true;
    let onGatewayRouteCheck: (() => void) | undefined;

    let dataRoot: string;
    let store: typeof AccountStore;
    let beforeRename: (() => void) | undefined;
    let duringLegacyCleanup: (() => Promise<void>) | undefined;
    const MOCKED_MODULES = [
      '../../lib/paths',
      '../../lib/secure-storage-policy',
      'node:fs/promises',
      '../../helper-runs/helper-runs',
      '../../lib/preferences-store',
      '../../lib/main-process-logging',
      '../../lib/canopy-cloud-account-store',
      '../../canopy-cloud/session-status',
      '../../lib/model-gateway-state',
    ] as const;

    async function load(
      realStore = false,
    ): Promise<typeof GmailTriggerReaderModule> {
      let loaded: typeof GmailTriggerReaderModule | undefined;
      await jest.isolateModulesAsync(async () => {
        // electron-daemon-runtime-client.test.ts registers file-level mocks for
        // `@canopy/core-platform`, `../electron-daemon-owner`, and
        // `../../canopy-cloud/daemon-account-provisioning`; drive them in place.
        const platformMock = jest.requireMock<{
          hostPlatformOperatingSystem: jest.Mock<string>;
        }>('@canopy/core-platform');
        platformMock.hostPlatformOperatingSystem.mockImplementation(
          () => platform,
        );
        Object.assign(jest.requireMock<object>('../electron-daemon-owner'), {
          ensureDaemonAgentOwnerSettlement: ensureOwnerSettlement,
          getDaemonPipelineOwnerClient: (): Promise<object> =>
            Promise.resolve({
              signal: new AbortController().signal,
              identity: { runtimeId: 'rt-1', daemonEpoch: 'epoch-1' },
              instruction,
            }),
        });
        Object.assign(
          jest.requireMock<object>(
            '../../canopy-cloud/daemon-account-provisioning',
          ),
          {
            resolveDaemonCloudAccountCustodyBinding: jest.fn(() =>
              Promise.resolve(resolvedCustodyBinding),
            ),
          },
        );
        jest.doMock('../../helper-runs/helper-runs', () => ({
          runStructuredHelperThroughWorker: inMain,
          runHelperThroughWorker: jest.fn(() => {
            throw new Error('no staged helper launch in main');
          }),
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          readLocalMemoryEnabledPreference: jest.fn(() =>
            Promise.resolve(true),
          ),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessDebug: logDebug,
          logMainProcessWarn: logWarn,
        }));
        jest.doMock('../../canopy-cloud/session-status', () => ({
          ...jest.requireActual<object>('../../canopy-cloud/session-status'),
          isCanopyCloudSessionExpired: (): boolean => expired,
        }));
        if (realStore) {
          jest.dontMock('../../lib/canopy-cloud-account-store');
          jest.doMock('../../lib/secure-storage-policy', () => ({
            getSecureStorageFailure: (): undefined => undefined,
            getSecretStoragePolicy: (): object => ({
              assertCanRead: jest.fn(),
              assertCanWrite: jest.fn(),
              getStatus: (): object => ({ backend: 'test' }),
              encrypt: (text: string): Buffer => Buffer.from(text),
              decrypt: (bytes: Buffer): string => bytes.toString(),
            }),
          }));
          jest.doMock('node:fs/promises', () => ({
            ...jest.requireActual<object>('node:fs/promises'),
            rename: async (
              ...args: Parameters<typeof rename>
            ): Promise<void> => {
              if (args[1] === join(dataRoot, 'account')) beforeRename?.();
              await rename(...args);
            },
            rm: async (...args: Parameters<typeof rm>): Promise<void> => {
              if (args[0] === join(dataRoot, 'legacy'))
                await duringLegacyCleanup?.();
              await rm(...args);
            },
          }));
        } else
          jest.doMock('../../lib/canopy-cloud-account-store', () => ({
            ...jest.requireActual<object>(
              '../../lib/canopy-cloud-account-store',
            ),
            subscribeCanopyCloudAccountChanges: (
              listener: (entry: object | null) => void,
            ): (() => void) => {
              commitListeners.add(listener);
              return (): void => {
                commitListeners.delete(listener);
              };
            },
            readCanopyCloudAccountWithStatus: jest.fn(() =>
              Promise.resolve(cloudStoreRead),
            ),
          }));
        jest.doMock('../../lib/model-gateway-state', () => ({
          readLocalModelGatewayProjectionStatus: (): Promise<object> => {
            onGatewayRouteCheck?.();
            return Promise.resolve(
              deviceReadable
                ? {
                    ok: true,
                    projection: gatewayRouteOk ? null : { enforced: true },
                  }
                : { ok: false },
            );
          },
        }));
        jest.doMock('../../lib/paths', () => ({
          ...jest.requireActual<object>('../../lib/paths'),
          getDataDir: (): string => dataRoot,
          getCanopyCloudAccountFilePath: (): string =>
            join(dataRoot, 'account'),
          getLegacyCanopyCloudAccountFilePath: (): string =>
            join(dataRoot, 'legacy'),
          getInternalLegacySharedCanopyCloudAccountFilePath: (): null => null,
        }));
        if (realStore)
          store = await import('../../lib/canopy-cloud-account-store');
        loaded = await import('../../bots/gmail-trigger-reader');
      });
      // The mocks and factories above share this scope; drop the graph from
      // it so only the caller holds it (CAN-9907).
      const reader = loaded;
      loaded = undefined;
      if (!reader) throw new Error('gmail-trigger-reader did not load');
      return reader;
    }

    beforeEach(async () => {
      dataRoot = await mkdtemp(join(tmpdir(), 'gmail-desktop-'));
      beforeRename = undefined;
      duringLegacyCleanup = undefined;
      instruction.mockReset();
      ensureOwnerSettlement.mockReset();
      inMain.mockReset();
      logDebug.mockReset();
      logWarn.mockReset();
      platform = 'darwin';
      cloudStoreRead = { status: 'ok', entry: null };
      resolvedCustodyBinding = { kind: 'signed_out' };
      expired = false;
      deviceReadable = true;
      commitListeners.clear();
      gatewayRouteOk = true;
      onGatewayRouteCheck = undefined;
    });

    afterEach(async () => {
      releaseMocks(MOCKED_MODULES);
      store = undefined as never;
      await rm(dataRoot, { recursive: true, force: true });
    });

    afterAll(() => {
      const provisioning = jest.requireMock<Record<string, unknown>>(
        '../../canopy-cloud/daemon-account-provisioning',
      );
      delete provisioning.resolveDaemonCloudAccountCustodyBinding;
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'sends one schema-valid worker.agent.helper.request on %s, replays raw events into the reader, and runs nothing in main',
      async (os) => {
        platform = os;
        const reader = await load();
        instruction.mockResolvedValueOnce({
          kind: 'gmail_trigger_poll',
          candidates: [],
          usage: { inputTokens: 11, outputTokens: 4 },
          connectorRead: {
            status: 'ok',
            events: [INIT, CALL, ANSWER],
          },
        });
        const outcome = await reader.readGmailTriggerMail({
          search: { afterEpochSeconds: AFTER, label: null, pageToken: null },
          disallowedTools: [],
          workOwner: { kind: 'personal' },
          observedAt: OBSERVED_AT,
        });
        expect(outcome).toEqual({
          kind: 'ok',
          messages: [
            {
              messageId: 'm1',
              threadId: 't1',
              subject: 'Hello',
              senderAddress: 'alice@example.com',
              senderName: null,
              receivedAt: '2026-12-19T19:50:00.000Z',
              snippet: 'Hi there',
              url: 'https://mail.google.com/mail/u/0/#inbox/t1',
            },
          ],
          skipped: 0,
          nextPageToken: null,
          disallowedTools: ['mcp__claude_ai_Slack'],
          usage: { inputTokens: 11, outputTokens: 4 },
        });
        expect(instruction).toHaveBeenCalledTimes(1);
        const [op, wire] = instruction.mock.calls[0] ?? [];
        expect(op).toBe('worker.agent.helper.request');
        const parsed =
          WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS[
            'worker.agent.helper.request'
          ].params.safeParse(wire);
        expect(parsed.success).toBe(true);
        const params = wire as WorkerAgentHelperRequestParams;
        expect(params).toMatchObject({
          version: 1,
          kind: 'gmail_trigger_poll',
          model: 'haiku',
          maxTurns: 2,
          localMemoryEnabled: true,
          connectorRead: {
            tool: TOOL,
            disallowedTools: [],
            custody: { kind: 'signed_out' },
          },
        });
        expect(wire).not.toHaveProperty('cwd');
        expect(wire).not.toHaveProperty('envOverride');
        expect(ensureOwnerSettlement).not.toHaveBeenCalled();
        expect(inMain).not.toHaveBeenCalled();
      },
    );

    it('maps daemon route, policy, init-unavailable, provider-failure and unreachable errors cleanly with nothing run in main', async () => {
      const reader = await load();
      const baseInput = {
        search: { afterEpochSeconds: AFTER, label: null, pageToken: null },
        disallowedTools: ['mcp__claude_ai_Slack'],
        workOwner: { kind: 'personal' } as const,
        observedAt: OBSERVED_AT,
      };

      // 1. Non-native route (AI Credits / account proxy / model gateway) -> own_sign_in
      instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'capability_unavailable',
          code: 'worker.agent.helperConnectorReadRoute',
          message: 'This helper runs only on your own Claude sign-in.',
          retry: { kind: 'never' },
        }),
      );
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'not_connected',
        reason: 'own_sign_in',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });

      // 2. Org model policy blocked -> model_blocked
      instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'permission_denied',
          code: 'worker.agent.helperPolicyBlocked',
          message: 'The organization model policy blocks this helper model.',
          retry: { kind: 'never' },
        }),
      );
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'error',
        reason: 'model_blocked',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });

      // 3. Init unavailable (tool_missing + needs-auth) -> gmail_not_linked,
      //    logged at debug (not warn) since unlinked Gmail is expected.
      logDebug.mockClear();
      logWarn.mockClear();
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: {},
        connectorRead: {
          status: 'unavailable',
          unavailableStatus: 'tool_missing',
          events: [
            {
              ...INIT,
              tools: ['StructuredOutput'],
              mcp_servers: [{ name: 'claude.ai Gmail', status: 'needs-auth' }],
            },
          ],
        },
      });
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'not_connected',
        reason: 'gmail_not_linked',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });
      expect(logDebug).toHaveBeenCalledWith(
        '[helper] Connector read unavailable',
        expect.objectContaining({
          kind: 'gmail_trigger_poll',
          route: 'daemon',
        }),
      );
      expect(logWarn).not.toHaveBeenCalled();

      // 4. Init unavailable (api_key) -> not_connected / api_key, also debug
      logDebug.mockClear();
      logWarn.mockClear();
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: {},
        connectorRead: {
          status: 'unavailable',
          unavailableStatus: 'api_key',
          events: [{ ...INIT, apiKeySource: 'ANTHROPIC_API_KEY' }],
        },
      });
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'not_connected',
        reason: 'api_key',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });
      expect(logDebug).toHaveBeenCalled();
      expect(logWarn).not.toHaveBeenCalled();

      // 5. Provider failure with 429 signal -> usage_limit with usage preserved
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: { inputTokens: 3 },
        connectorRead: {
          status: 'failed',
          events: [
            INIT,
            {
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              api_error_status: 429,
            },
          ],
        },
      });
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'usage_limit',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: { inputTokens: 3 },
      });

      // 6. Provider failure AFTER verified search pair still succeeds
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: { inputTokens: 9 },
        connectorRead: {
          status: 'failed',
          events: [INIT, CALL, ANSWER],
        },
      });
      await expect(
        reader.readGmailTriggerMail(baseInput),
      ).resolves.toMatchObject({
        kind: 'ok',
        usage: { inputTokens: 9 },
      });

      // 7. Connector-read event overflow fails explicitly with usage preserved
      //    instead of silently returning `unverified`.
      logWarn.mockClear();
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: { inputTokens: 6 },
        connectorRead: {
          status: 'overflow',
          events: [INIT],
        },
      });
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'error',
        reason: 'failed',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: { inputTokens: 6 },
      });
      expect(logWarn).toHaveBeenCalledWith(
        '[helper] Connector read events exceeded bound',
        expect.objectContaining({
          kind: 'gmail_trigger_poll',
          route: 'daemon',
          code: 'worker.agent.helperConnectorReadOverflow',
        }),
      );

      // 8. Large (>2.5 MiB serialized event, with 1.6 MiB Gmail JSON under the
      //    reader's 2M-char cap) passes through intact as `ok`.
      const largeAnswer = {
        type: 'user',
        parent_tool_use_id: null,
        extraSdkMetadata: 'm'.repeat(1_200_000),
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-1',
              content: JSON.stringify({
                threads: [
                  {
                    id: 't-big',
                    messages: [
                      {
                        id: 'm-big',
                        sender: 'alice@example.com',
                        date: '2026-12-19T19:50:00Z',
                        labelIds: ['INBOX'],
                        subject: 'Large page',
                        snippet: 'x'.repeat(1_600_000),
                        viewUrl:
                          'https://mail.google.com/mail/u/0/#inbox/t-big',
                      },
                    ],
                  },
                ],
              }),
            },
          ],
        },
      };
      expect(
        Buffer.byteLength(JSON.stringify(largeAnswer), 'utf8'),
      ).toBeGreaterThan(2_621_440);
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: { inputTokens: 1200 },
        connectorRead: {
          status: 'ok',
          events: [INIT, CALL, largeAnswer],
        },
      });
      const largeOutcome = await reader.readGmailTriggerMail(baseInput);
      expect(largeOutcome).toMatchObject({
        kind: 'ok',
        skipped: 0,
        nextPageToken: null,
        usage: { inputTokens: 1200 },
      });
      if (largeOutcome.kind === 'ok') {
        expect(largeOutcome.messages).toHaveLength(1);
        expect(largeOutcome.messages[0]?.messageId).toBe('m-big');
      }

      // 9. Daemon unreachable fails typed with no in-main fallback
      instruction.mockRejectedValueOnce(new Error('socket closed'));
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'error',
        reason: 'failed',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });

      // 10. Over-256-char deny entries (incoming or discovered in init) are
      //     dropped before wire dispatch and never remembered.
      const overlongRule = `mcp__${'a'.repeat(252)}`;
      const overlongTool = `${overlongRule}__search`;
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: { inputTokens: 2 },
        connectorRead: {
          status: 'ok',
          events: [
            { ...INIT, tools: ['StructuredOutput', TOOL, overlongTool] },
            CALL,
            ANSWER,
          ],
        },
      });
      const filteredOutcome = await reader.readGmailTriggerMail({
        ...baseInput,
        disallowedTools: ['mcp__claude_ai_Slack', overlongRule],
      });
      expect(filteredOutcome).toMatchObject({
        kind: 'ok',
        disallowedTools: ['mcp__claude_ai_Slack'],
      });
      const lastWire = instruction.mock.calls.at(-1)?.[1] as
        | WorkerAgentHelperRequestParams
        | undefined;
      expect(lastWire?.connectorRead?.disallowedTools).toEqual([
        'mcp__claude_ai_Slack',
      ]);

      // 11. C1a desktop custody reconciliation gates: pending/unreconciled
      //     custody, same-account enforced Personal gateway, and bound
      //     signed-in custody on the wire.
      const callsBefore = instruction.mock.calls.length;
      resolvedCustodyBinding = undefined;
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'not_connected',
        reason: 'own_sign_in',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });

      cloudStoreRead = {
        status: 'ok',
        entry: {
          apiKey: 'sk-test',
          createdAt: '2026-12-19',
          updatedAt: '2026-12-20',
          enforcedSettings: [],
        },
      };
      resolvedCustodyBinding = undefined;
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'not_connected',
        reason: 'own_sign_in',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });

      resolvedCustodyBinding = {
        kind: 'signed_in',
        routeIdentity: 'account:acct-1',
        credentialGeneration: 3,
      };
      gatewayRouteOk = false;
      await expect(reader.readGmailTriggerMail(baseInput)).resolves.toEqual({
        kind: 'not_connected',
        reason: 'own_sign_in',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });
      expect(instruction.mock.calls.length).toBe(callsBefore);

      // Signed-in reconciled state sends the bound routeIdentity and generation.
      gatewayRouteOk = true;
      instruction.mockResolvedValueOnce({
        kind: 'gmail_trigger_poll',
        candidates: [],
        usage: { inputTokens: 1 },
        connectorRead: { status: 'ok', events: [INIT, CALL, ANSWER] },
      });
      await expect(
        reader.readGmailTriggerMail(baseInput),
      ).resolves.toMatchObject({ kind: 'ok' });
      const signedInWire = instruction.mock.calls.at(-1)?.[1] as
        | WorkerAgentHelperRequestParams
        | undefined;
      expect(typeof signedInWire?.connectorRead?.custody?.admissionEpoch).toBe(
        'string',
      );
      expect(
        signedInWire?.connectorRead?.custody?.admissionGeneration,
      ).toBeGreaterThan(0);
      expect(signedInWire?.connectorRead?.custody).toMatchObject({
        kind: 'signed_in',
        routeIdentity: 'account:acct-1',
        credentialGeneration: 3,
      });

      expect(ensureOwnerSettlement).not.toHaveBeenCalled();
      expect(inMain).not.toHaveBeenCalled();
    });

    it('C1a & I1: currentCustodyBinding binds live daemon custody by runtime+epoch, supports fresh inactive signed-out profiles, and catches stale clears or replacements', async () => {
      const { cloudAccountCredentialDigest, createDaemonCloudAccountRoute } =
        await import('../../canopy-cloud/daemon-account-route');
      const endpointAuthority = 'https://cloud.test/api';
      const entryA = {
        apiKey: 'sk-account-a',
        accountId: 'acct-a',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      };
      const digestA = cloudAccountCredentialDigest(entryA.apiKey);
      const digestB = cloudAccountCredentialDigest('sk-account-b');
      let currentEntry: typeof entryA | null = null;
      let liveView: {
        state: 'inactive' | 'active' | 'unavailable';
        endpointAuthority: string;
        credentialDigest: string | null;
        credentialGeneration: number;
        sessionExpired: boolean;
        entry: Record<string, string> | null;
      } = {
        state: 'inactive',
        endpointAuthority,
        credentialDigest: null,
        credentialGeneration: 0,
        sessionExpired: false,
        entry: null,
      };
      const route = createDaemonCloudAccountRoute({
        selected: true,
        current: () => Promise.resolve(currentEntry),
        endpointAuthority: () => endpointAuthority,
      });
      const sessionAc = new AbortController();
      const observedClient = {
        signal: sessionAc.signal,
        identity: { runtimeId: 'rt-owner', daemonEpoch: 'epoch-7' },
        query: jest.fn(() => Promise.resolve(liveView)),
        instruction: jest.fn(() =>
          Promise.resolve({
            status: 'provisioned' as const,
            custody: liveView,
          }),
        ),
      };
      route.observe({
        signal: sessionAc.signal,
        client: observedClient,
        lease: { state: 'active', lease: { leaseId: 'lease-1' } },
      });
      await route.idle();

      // Separate owner client on the SAME daemon instance (runtimeId + daemonEpoch)
      // must reconcile cleanly without requiring exact object equality.
      const ownerAc = new AbortController();
      const sameDaemonOwner = {
        signal: ownerAc.signal,
        identity: { runtimeId: 'rt-owner', daemonEpoch: 'epoch-7' },
        query: (): Promise<never> => Promise.reject(new Error('unused')),
        instruction: (): Promise<never> => Promise.reject(new Error('unused')),
      };
      const otherDaemonOwner = {
        signal: ownerAc.signal,
        identity: { runtimeId: 'rt-other', daemonEpoch: 'epoch-7' },
        query: (): Promise<never> => Promise.reject(new Error('unused')),
        instruction: (): Promise<never> => Promise.reject(new Error('unused')),
      };

      // 1. I1: fresh Personal profile (state: 'inactive', digest: null) resolves
      //    signed_out on the matching daemon, and undefined on a different daemon.
      await expect(
        route.currentCustodyBinding(sameDaemonOwner, null),
      ).resolves.toEqual({ kind: 'signed_out' });
      await expect(
        route.currentCustodyBinding(otherDaemonOwner, null),
      ).resolves.toBeUndefined();

      // 2. Signed-in reconciliation resolves exact routeIdentity + generation.
      currentEntry = entryA;
      liveView = {
        state: 'active',
        endpointAuthority,
        credentialDigest: digestA,
        credentialGeneration: 4,
        sessionExpired: false,
        entry: {
          accountId: 'acct-a',
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
        },
      };
      route.changed(entryA);
      await route.idle();
      await expect(
        route.currentCustodyBinding(sameDaemonOwner, entryA),
      ).resolves.toEqual({
        kind: 'signed_in',
        routeIdentity: digestA,
        credentialGeneration: 4,
      });
      // Different daemon instance is refused even while another session holds digestA.
      await expect(
        route.currentCustodyBinding(otherDaemonOwner, entryA),
      ).resolves.toBeUndefined();

      const before = observedClient.instruction.mock.calls.length;
      const confirmation = { ...entryA, updatedAt: '2026-12-20T00:01:00.000Z' };
      route.committed(confirmation);
      await route.idle();
      expect(observedClient.instruction).toHaveBeenCalledTimes(before);
      const restricted = {
        ...entryA,
        personalModelGateway: { enforced: true },
      };
      route.committed(restricted);
      await route.idle();
      expect(observedClient.instruction).toHaveBeenCalledTimes(before + 1);
      await expect(
        route.currentCustodyBinding(sameDaemonOwner, entryA),
      ).resolves.toBeUndefined();
      route.committed(entryA);
      await route.idle();

      // 3. C1a: subsequent clear on the SAME daemon is caught live (not masked
      //    by an earlier positive observation).
      liveView = {
        state: 'active',
        endpointAuthority,
        credentialDigest: null,
        credentialGeneration: 5,
        sessionExpired: false,
        entry: null,
      };
      await expect(
        route.currentCustodyBinding(sameDaemonOwner, entryA),
      ).resolves.toBeUndefined();

      // 4. C1a: subsequent replacement by another account on the SAME daemon is
      //    caught live.
      liveView = {
        state: 'active',
        endpointAuthority,
        credentialDigest: digestB,
        credentialGeneration: 6,
        sessionExpired: false,
        entry: {
          accountId: 'acct-b',
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
        },
      };
      await expect(
        route.currentCustodyBinding(sameDaemonOwner, entryA),
      ).resolves.toBeUndefined();

      sessionAc.abort();
      ownerAc.abort();
    });

    it.each([
      'restriction',
      'queued-capabilities',
      'reply-capabilities',
    ] as const)('Gmail credential install: %s', async (change) => {
      const reader = await load(true);
      const entry = await store.saveCanopyCloudAccount({
        apiKey: 'sk-test',
        createdAt: OBSERVED_AT.toISOString(),
        updatedAt: OBSERVED_AT.toISOString(),
        capabilities: [],
        enforcedSettings: [],
      });
      resolvedCustodyBinding = {
        kind: 'signed_in',
        routeIdentity: 'acct-1',
        credentialGeneration: 3,
      };
      const { connectorReadAdmissionCurrent } =
        await import('@canopy/core-runtime/node/agent/helpers');
      let posts = 0;
      let revokedBeforeRename = false;
      let installedBeforeNotification = false;
      let notified = false;
      let liveBeforeSave = false;
      let liveAfterMerge = false;
      const stop = store.subscribeCanopyCloudAccountChanges(() => {
        notified = true;
      });
      instruction.mockImplementationOnce(async (_op, wire) => {
        const custody = (wire as WorkerAgentHelperRequestParams).connectorRead
          ?.custody;
        if (!custody) throw new Error('Missing admission');
        const current = (): boolean =>
          connectorReadAdmissionCurrent(dataRoot, custody);
        const dispatch = (): void => {
          if (current()) posts++;
        };
        liveBeforeSave = current();
        if (change === 'restriction') {
          // Hold cleanup after the real atomic rename, before the cache and
          // publisher catch up. The queued host must already see revocation.
          beforeRename = (): void => {
            revokedBeforeRename = !current();
          };
          duringLegacyCleanup = async (): Promise<void> => {
            const disk = await store.readCanopyCloudAccountWithStatus({
              cache: false,
            });
            installedBeforeNotification =
              !notified &&
              disk.status === 'ok' &&
              disk.entry?.apiKey === entry.apiKey &&
              disk.entry.personalModelGatewayEnforcementUnavailable === true;
            dispatch();
          };
          await store.saveCanopyCloudAccount({
            ...entry,
            personalModelGatewayEnforcementUnavailable: true,
          });
          throw new Error('refused');
        }
        if (change === 'reply-capabilities') dispatch();
        await store.mergeCanopyCloudAccountCapabilities(['mail'], entry.apiKey);
        liveAfterMerge = current();
        if (change === 'queued-capabilities') dispatch();
        return {
          kind: 'gmail_trigger_poll',
          candidates: [],
          usage: {},
          connectorRead: { status: 'ok', events: [INIT, CALL, ANSWER] },
        };
      });
      const outcome = await reader.readGmailTriggerMail({
        search: { afterEpochSeconds: AFTER, label: null, pageToken: null },
        disallowedTools: ['mcp__claude_ai_Slack'],
        workOwner: { kind: 'personal' },
        observedAt: OBSERVED_AT,
      });
      stop();
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(liveBeforeSave).toBe(true);
      expect(notified).toBe(true);
      if (change === 'restriction') {
        expect(installedBeforeNotification).toBe(true);
        expect(posts).toBe(0);
        expect(revokedBeforeRename).toBe(true);
        expect(outcome).toMatchObject({
          kind: 'not_connected',
          reason: 'own_sign_in',
        });
      } else {
        expect(posts).toBe(1);
        expect(liveAfterMerge).toBe(true);
        expect(outcome.kind).toBe('ok');
      }
    });

    it.each([
      'timestamp',
      'rejection',
      'policy-unavailable',
      'gateway-unavailable',
      'device-unreadable',
      'desktop-commit',
    ] as const)('Gmail desktop fence: %s', async (change) => {
      const reader = await load();
      const priorListeners = commitListeners.size;
      const entry = {
        apiKey: 'sk-same-key',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
        capabilities: [],
        enforcedSettings: [],
        ...(change === 'policy-unavailable' && {
          telemetryEnforcementUnavailable: true,
        }),
        ...(change === 'gateway-unavailable' && {
          modelGatewayEnforcementUnavailable: true,
        }),
      };
      cloudStoreRead = { status: 'ok', entry };
      resolvedCustodyBinding = {
        kind: 'signed_in',
        routeIdentity: 'acct-1',
        credentialGeneration: 3,
      };
      deviceReadable = change !== 'device-unreadable';
      let checked = false;
      onGatewayRouteCheck = (): void => {
        checked = true;
        if (change === 'timestamp')
          cloudStoreRead = {
            status: 'ok',
            entry: { ...entry, updatedAt: '2026-12-20T00:01:00.000Z' },
          };
        if (change === 'rejection') expired = true;
      };
      let revoked = false;
      instruction.mockImplementationOnce(async (_op, wire) => {
        if (change === 'desktop-commit') {
          const next = { ...entry, personalModelGateway: { enforced: true } };
          const custody = (wire as WorkerAgentHelperRequestParams).connectorRead
            ?.custody;
          if (custody) {
            const { connectorReadAdmissionCurrent } =
              await import('@canopy/core-runtime/node/agent/helpers');
            const current = (): boolean =>
              connectorReadAdmissionCurrent(dataRoot, custody);
            expect(
              connectorReadAdmissionCurrent(dataRoot, {
                ...custody,
                admissionGeneration: custody.admissionGeneration + 1,
              }),
            ).toBe(false);
            const wasLive = current();
            for (const listener of commitListeners) listener(next);
            revoked = wasLive && !current();
          }
        }
        return {
          kind: 'gmail_trigger_poll',
          candidates: [],
          usage: {},
          connectorRead: { status: 'ok', events: [INIT, CALL, ANSWER] },
        };
      });
      const outcome = await reader.readGmailTriggerMail({
        search: { afterEpochSeconds: AFTER, label: null, pageToken: null },
        disallowedTools: ['mcp__claude_ai_Slack'],
        workOwner: { kind: 'personal' },
        observedAt: OBSERVED_AT,
      });
      if (change === 'timestamp' || change === 'rejection')
        expect(checked).toBe(true);
      if (change === 'desktop-commit') expect(revoked).toBe(true);
      else if (change === 'timestamp') {
        expect(instruction).toHaveBeenCalledTimes(1);
        expect(outcome.kind).toBe('ok');
      } else expect(instruction).not.toHaveBeenCalled();
      expect(commitListeners.size).toBe(priorListeners);
    });

    it('C1a non-key change: refuses when same-account policy or gateway fields change between gateway check and final store read', async () => {
      const reader = await load();
      cloudStoreRead = {
        status: 'ok',
        entry: {
          apiKey: 'sk-same-key',
          createdAt: '2026-12-20',
          updatedAt: '2026-12-20T00:00:00.000Z',
          personalModelGateway: null,
          enforcedSettings: [],
        },
      };
      resolvedCustodyBinding = {
        kind: 'signed_in',
        routeIdentity: 'acct-same',
        credentialGeneration: 2,
      };
      onGatewayRouteCheck = (): void => {
        // Metadata-only commit on the SAME apiKey enables an enforced Personal
        // gateway during the device check, with no change to updatedAt.
        cloudStoreRead = {
          status: 'ok',
          entry: {
            apiKey: 'sk-same-key',
            createdAt: '2026-12-20',
            updatedAt: '2026-12-20T00:00:00.000Z',
            personalModelGateway: { enforced: true },
            enforcedSettings: [],
          },
        };
      };
      await expect(
        reader.readGmailTriggerMail({
          search: { afterEpochSeconds: AFTER, label: null, pageToken: null },
          disallowedTools: ['mcp__claude_ai_Slack'],
          workOwner: { kind: 'personal' },
          observedAt: OBSERVED_AT,
        }),
      ).resolves.toEqual({
        kind: 'not_connected',
        reason: 'own_sign_in',
        disallowedTools: ['mcp__claude_ai_Slack'],
        usage: {},
      });
      expect(instruction).not.toHaveBeenCalled();
    });
  });
}
