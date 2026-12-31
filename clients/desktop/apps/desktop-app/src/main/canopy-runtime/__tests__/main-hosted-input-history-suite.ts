import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import { claudeProjectDirCandidates } from '@canopy/execution-engine/node/claude/claude-project-paths';
import {
  WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION,
  WorkerAgentHostActionRequestSchema,
} from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import * as chatClaudeConfig from '../../lib/chat-claude-config-dir';
import * as resolveWorktree from '../../lib/resolve-worktree';
import * as observability from '../../observability/ingest';
import {
  answerMainHostedInput,
  MainHostedInputs,
  observeMainHostedInput,
} from '../daemon-chat-main-hosted-input-route';
import { readMainHostedInputHistory } from '../main-hosted-input-history';
import { recordSteeredInput } from '../main-hosted-steered-input-record';

type Fields = Record<string, unknown>;

const signal = new AbortController().signal;
const LAST_RUN = 1;
const RUN = 'run-1';
const target = {
  projectId: 'workspace',
  worktreeId: 'worktree',
  chatId: 'chat-1',
  userMessageId: 'msg-root',
};

const historyOf = (attempt: Fields, attemptCount = 1): Fields => ({
  kind: 'chatTurn.mainHosted.history',
  scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
  chatId: 'chat-1',
  messageId: 'msg-steered',
  attemptCount,
  attempts: [{ attemptId: 'attempt-1', createdAtMs: LAST_RUN, ...attempt }],
});

const verdictOf = async (request: Fields): Promise<unknown> => {
  const parsed = WorkerAgentHostActionRequestSchema.parse(request);
  if (parsed.kind !== 'chatTurn.mainHosted.history')
    throw new Error('Expected a history request');
  const answer = await readMainHostedInputHistory(parsed, signal);
  return answer.attempts[0]?.verdict;
};

export function registerMainHostedInputHistorySuite(): void {
  it.each<[string, Fields]>([
    ['a project chat', {}],
    ['a Cowork chat', { cwdRootId: COWORK_WORKSPACE_FILE_ROOT_ID }],
    [
      'a paired device',
      {
        pairedSender: {
          controllerDeviceId: 'phone',
          bridgeId: 7,
          ownerInstance: '9ed70fe0-b2a0-4b6a-9e90-d5dd7271101a',
          senderLabel: 'Phone',
        },
      },
    ],
  ])(
    'CAN-9909: leaves a queued message of %s with the older core-daemon that offers it',
    async (_from, { cwdRootId = 'root', ...sender }) => {
      const offer = {
        kind: 'chatTurn.mainHosted.offer',
        offerId: 'offer-1',
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        chatId: 'chat-1',
        messageId: 'msg-1',
        queueEntryId: 'row-1',
        receipt: { attemptRef: 'attempt-1', admissionGeneration: 1 },
        intent: {
          cwdRootId,
          model: {
            selectedModelId: 'gpt-5-codex',
            thinkingLevel: null,
            speed: null,
            contextWindow: null,
          },
          approval: { mode: 'ask', policyRevision: 7 },
        },
        approvalMode: 'ask',
        text: 'Go on',
        ...sender,
      };
      const chat = {
        session: {
          providerSessionId: null,
          codexReconstructionSeedId: null,
          globalInstructionsSnapshot: null,
        },
        deferredToolsAllowed: true,
      };
      await expect(
        answerMainHostedInput({ ...offer, chat }, signal),
      ).resolves.toEqual({
        status: 'chatTurn.mainHosted.offer',
        offerId: 'offer-1',
        declined: 'wait',
      });
      await expect(answerMainHostedInput(offer, signal)).rejects.toMatchObject({
        payload: { details: { reason: 'runs_in_core' } },
      });
    },
  );

  describe("a steered message's delivery, read in the agent's own history (CAN-9908)", () => {
    let root: string;
    let codexHome: string | undefined;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'steer-history-')));
      codexHome = process.env.CODEX_HOME;
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      if (codexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = codexHome;
      await rm(root, { recursive: true, force: true });
    });

    it('reads a Claude message in the chat folder and config: delivered, not delivered, or not known while this app may still deliver it', async () => {
      const cwd = join(root, 'cwd');
      const configDir = join(root, 'claude');
      const [slug] = await claudeProjectDirCandidates(cwd);
      if (!slug) throw new Error('Expected a project folder name');
      await mkdir(join(configDir, 'projects', slug), { recursive: true });
      await writeFile(
        join(configDir, 'projects', slug, 'session-1.jsonl'),
        JSON.stringify({
          sessionId: 'session-1',
          type: 'user',
          uuid: 'attempt-1',
        }),
      );
      const folder = jest
        .spyOn(resolveWorktree, 'resolveWorktreeCwd')
        .mockReturnValue(cwd);
      const config = jest
        .spyOn(chatClaudeConfig, 'chatClaudeConfigDir')
        .mockResolvedValue(configDir);
      const claude = {
        provider: 'claude',
        target: { sessionId: 'session-1' },
      };
      const absent = { ...claude, attemptId: 'attempt-2' };
      await expect(
        verdictOf({
          ...historyOf(claude),
          selectedRepoId: 'repo-web',
          interfaceMode: 'canopy',
        }),
      ).resolves.toBe('found');
      expect(folder).toHaveBeenCalledWith('workspace', 'worktree', 'repo-web');
      expect(config).toHaveBeenCalledWith({
        projectId: 'workspace',
        worktreeId: 'worktree',
        cwd,
        tab: { interfaceMode: 'canopy' },
      });
      await expect(verdictOf(historyOf(absent))).resolves.toBe('not-found');
      await expect(
        verdictOf(historyOf({ ...absent, createdAtMs: Date.now() })),
      ).resolves.toBe('unreadable');
      await expect(
        verdictOf(
          historyOf({ ...absent, target: { sessionId: 'session-gone' } }),
        ),
      ).resolves.toBe('unreadable');
      folder.mockImplementation(() => {
        throw new Error('The folder is gone.');
      });
      await expect(verdictOf(historyOf(claude))).resolves.toBe('unreadable');
    });

    it('reads a Codex message in its thread, and calls it not delivered only when the thread shows the turn it was sent to', async () => {
      const day = join(root, 'sessions', '2026', '12', '25');
      await mkdir(day, { recursive: true });
      process.env.CODEX_HOME = root;
      const event = (payload: Fields): string =>
        JSON.stringify({ type: 'event_msg', payload });
      await writeFile(
        join(day, 'rollout-2026-12-25T00-00-00-thread-1.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'thread-1' } }),
          event({ type: 'task_started', turn_id: 'turn-1' }),
          event({
            type: 'item_completed',
            item: { type: 'UserMessage', client_id: 'attempt-1' },
          }),
        ].join('\n'),
      );
      const codex = {
        provider: 'codex',
        target: { sessionId: 'thread-1', turnId: 'turn-1' },
      };
      const absent = { ...codex, attemptId: 'attempt-2' };
      await expect(verdictOf(historyOf(codex))).resolves.toBe('found');
      await expect(verdictOf(historyOf(absent))).resolves.toBe('not-found');
      await expect(
        verdictOf(historyOf({ ...absent, target: { sessionId: 'thread-1' } })),
      ).resolves.toBe('unreadable');
      await expect(
        verdictOf(historyOf({ ...absent, createdAtMs: Date.now() })),
      ).resolves.toBe('unreadable');
    });

    it.each([
      [false, 'joined the running turn'],
      [true, 'started a turn of its own'],
    ])(
      'puts a steered message in the agent run history once it is picked up (%s: %s)',
      async (startsTurn) => {
        const observeSteeringInput = jest.fn();
        jest
          .spyOn(observability, 'getExecutionObservabilityIngest')
          .mockReturnValue({ observeSteeringInput } as never);
        const session = {
          getSteeringCapabilities: () => ({
            provider: 'codex',
            generation: 'generation-1',
            steer: true,
            withdraw: true,
            interrupt: true,
          }),
          getSteeringTarget: () => ({
            sessionId: 'thread-1',
            turnId: 'turn-1',
          }),
          submitSteeringInput: (_text: string, attemptId: string) =>
            Promise.resolve({ kind: 'pending', attemptId }),
        } as unknown as AgentSession;
        const inputs = new MainHostedInputs(
          () => Promise.resolve(true),
          true,
          () => Promise.resolve([]),
          () => 0,
          () => Promise.resolve('same'),
          () => undefined,
        );
        const claimed = Promise.resolve({ turnRunId: RUN });
        inputs.claim(claimed);
        inputs.bind(
          session,
          { settle: jest.fn(), settlement: new Promise(() => undefined) },
          () => Promise.resolve(),
        );
        await claimed;
        const fileReferences = [
          { displayPath: 'a.ts', absolutePath: join(root, 'a.ts') },
        ];
        const observe = jest.fn(() =>
          Promise.resolve({
            observed: true,
            ...(startsTurn && { pickup: 'accepted' as const }),
          }),
        );
        const tell = (phase: string): Promise<unknown> =>
          observeMainHostedInput(observe, target, RUN, {
            mutationId: `delivery-${phase}`,
            source: 'provider',
            data: {
              type: 'canopy_input_delivery',
              provider: 'codex',
              generation: 'generation-1',
              attemptId: 'attempt-1',
              phase,
              startsTurn,
            },
          } as never);
        try {
          const capabilities = {
            kind: 'chatTurn.mainHosted.capabilities',
            turnRunId: RUN,
          };
          await expect(
            answerMainHostedInput(
              capabilities,
              signal,
              WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION,
            ),
          ).resolves.toMatchObject({
            target: { sessionId: 'thread-1', turnId: 'turn-1' },
          });
          await expect(
            answerMainHostedInput(
              capabilities,
              signal,
              WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION - 1,
            ),
          ).resolves.not.toHaveProperty('target');
          await expect(
            answerMainHostedInput(
              {
                kind: 'chatTurn.mainHosted.steer',
                turnRunId: RUN,
                params: {
                  turnRunId: RUN,
                  attemptId: 'attempt-1',
                  userMessageId: 'msg-steered',
                  text: 'Read a.ts\n\nLook at this',
                  expected: { generation: 'generation-1' },
                },
                input: {
                  text: 'Look at this',
                  fileReferences,
                  planMode: true,
                  initiationSource: 'user',
                  turnSource: 'person',
                },
              },
              signal,
              WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION,
              (...steered) => void recordSteeredInput(...steered),
            ),
          ).resolves.toMatchObject({ result: { kind: 'pending' } });
          await tell('accepted');
          expect(observeSteeringInput).not.toHaveBeenCalled();
          await tell('picked-up');
          await tell('picked-up');
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(observeSteeringInput.mock.calls).toEqual([
            [
              {
                projectId: 'workspace',
                worktreeId: 'worktree',
                chatId: 'chat-1',
                provider: 'codex',
                userMessageId: 'msg-steered',
                originalUserText: 'Look at this',
                submittedText: 'Read a.ts\n\nLook at this',
                fileReferences,
                planMode: true,
                initiationSource: 'user',
                turnSource: 'person',
                startsTurn,
              },
            ],
          ]);
        } finally {
          inputs.release();
        }
      },
    );
  });
}
