import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION,
  VOICE_SEND_LOGIN_REVISION,
  VoiceAgentReplyParamsSchema,
  VoiceHandoffAnswerParamsSchema,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import * as credential from '../../agents/claude-shell-login';
import { createDaemonVoiceInstructions } from '../../voice/daemon-voice-route';
import * as chatSession from '../daemon-chat-session';
import { buildLaunchIntent } from '../daemon-chat-send-launch';
import { connectTrustedMainSends } from '../daemon-trusted-host-connection';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { press } from './daemon-host-send-payer-suite';

const HOME = homedir();
const USUAL = join(HOME, '.claude');
const KEY = 'sk-ant-never-saved';

export function registerClaudeLoginRecordSuite(): void {
  describe('CAN-9907: the Claude login recorded with a message', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      ['nothing', {}, 'linux', 'saved'],
      ['an API key', { ANTHROPIC_API_KEY: KEY }, 'linux', 'shell'],
      ['a blank API key', { ANTHROPIC_API_KEY: ' ' }, 'linux', 'saved'],
      ['a bearer token', { ANTHROPIC_AUTH_TOKEN: KEY }, 'linux', 'shell'],
      ['a sign-in token', { CLAUDE_CODE_OAUTH_TOKEN: KEY }, 'linux', 'shell'],
      ['Bedrock on', { CLAUDE_CODE_USE_BEDROCK: '1' }, 'linux', 'shell'],
      ['Bedrock off', { CLAUDE_CODE_USE_BEDROCK: '0' }, 'linux', 'saved'],
      [
        'another folder',
        { CLAUDE_CONFIG_DIR: join(HOME, '.claude-work') },
        'linux',
        'shell',
      ],
      ['the usual folder', { CLAUDE_CONFIG_DIR: USUAL }, 'linux', 'saved'],
      [
        'the usual folder by name on a Mac',
        { CLAUDE_CONFIG_DIR: USUAL },
        'darwin',
        'shell',
      ],
      ['a blank folder', { CLAUDE_CONFIG_DIR: '' }, 'darwin', 'saved'],
    ] as const)('reads a shell with %s', (_name, env, platform, login) => {
      expect(credential.claudeLoginIn(env, platform, HOME)).toBe(login);
    });

    it.each([
      ['a project chat', undefined],
      ['the Workflow Assistant', PIPELINE_EDITOR_PROJECT_ID],
    ])(
      'goes with a message of %s, and only to a service that knows the field',
      async (_name, projectId) => {
        jest.spyOn(credential, 'claudeLoginOfShell').mockReturnValue('shell');
        let revision = CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION;
        let agentCustody = 'daemon';
        jest
          .spyOn(chatSession, 'openDaemonChatSession')
          .mockImplementation(() =>
            Promise.resolve({
              runtime: { agentCustody },
              manifest: {
                schemaRevisions: new Map([
                  ['core.chat.message.send', revision],
                ]),
              },
            } as never),
          );
        const request = press('m-1', undefined, projectId ? { projectId } : {});
        const recorded = async (): Promise<unknown> => {
          const { claudeLogin, serviceLogins } = await buildLaunchIntent(
            request,
            {
              workspaceId: request.projectId,
              worktreeId: request.worktreeId,
            },
            {
              findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
              resolveCwd: () => '/tree',
              approvalRevision: () => 0,
            },
          );
          return { claudeLogin, serviceLogins };
        };
        await expect(recorded()).resolves.toEqual({
          claudeLogin: 'shell',
          serviceLogins: true,
        });
        agentCustody = 'electron';
        await expect(recorded()).resolves.toEqual({ claudeLogin: 'shell' });
        agentCustody = 'daemon';
        revision -= 1;
        await expect(recorded()).resolves.toEqual({});
      },
    );

    it('stops the send when it cannot be read', async () => {
      const failure = new Error('The connection closed.');
      jest
        .spyOn(chatSession, 'openDaemonChatSession')
        .mockRejectedValue(failure);
      const request = press('m-1', undefined);
      await expect(
        buildLaunchIntent(
          request,
          { workspaceId: request.projectId, worktreeId: request.worktreeId },
          {
            findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
            resolveCwd: () => '/tree',
            approvalRevision: () => 0,
          },
        ),
      ).rejects.toBe(failure);
    });

    it.each([
      ['daemon', { claudeLogin: 'shell', serviceLogins: true }],
      ['electron', { claudeLogin: 'shell' }],
      ['shared', { claudeLogin: 'shell' }],
    ])(
      "is read from an agent's own connection when no other can open: %s",
      async (agentCustody, login) => {
        jest.spyOn(credential, 'claudeLoginOfShell').mockReturnValue('shell');
        jest
          .spyOn(chatSession, 'openDaemonChatSession')
          .mockResolvedValueOnce({
            instruction: jest.fn(),
            runtime: { agentCustody },
            manifest: {
              schemaRevisions: new Map([
                [
                  'core.chat.message.send',
                  CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION,
                ],
              ]),
            },
          } as never)
          .mockRejectedValue(new Error('not started'));
        const service = await connectTrustedMainSends();
        const request = press('m-1', undefined);
        const intent = buildLaunchIntent(
          request,
          { workspaceId: request.projectId, worktreeId: request.worktreeId },
          {
            agent: { service } as never,
            findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
            resolveCwd: () => '/tree',
            approvalRevision: () => 0,
          },
        );
        await expect(
          intent.then(({ claudeLogin, serviceLogins }) => ({
            claudeLogin,
            serviceLogins,
          })),
        ).resolves.toEqual(login);
      },
    );

    it('goes with a spoken message, and only to a service that knows the field', async () => {
      jest.spyOn(credential, 'claudeLoginOfShell').mockReturnValue('shell');
      let revision = VOICE_SEND_LOGIN_REVISION;
      let agentCustody = 'daemon';
      const instruction = jest.fn<Promise<unknown>, [string, unknown]>(() =>
        Promise.resolve({}),
      );
      const voice = createDaemonVoiceInstructions({
        chatHostPlatform: () => 'linux',
        openDaemonChatSession: () =>
          Promise.resolve({
            runtime: { agentCustody },
            manifest: {
              schemaRevisions: new Map([
                ['core.voice.agent.reply', revision],
                ['core.voice.handoff.answer', revision],
              ]),
            },
            instruction,
          } as never),
        typedChatDaemonError: (error) => error,
      });
      const target = {
        projectId: 'project-1',
        worktreeId: '11111111-1111-4111-8111-111111111111',
        chatId: 'chat-1',
      };
      const sessionId = 'voice-session-000001';
      const context = {
        signal: new AbortController().signal,
        caller: {
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.chat.write'],
          principalId: 'local-desktop-user',
          clientInstanceId: 'voice-mode',
        },
      } as never;
      const forged = { claudeLogin: 'saved' as const };
      const recorded = async (): Promise<unknown[]> => {
        instruction.mockClear();
        await voice['core.voice.agent.reply'](
          {
            target,
            sessionId,
            utteranceId: 'spoken-voice-000001',
            text: 'Check the build.',
            login: forged,
          },
          context,
        );
        await voice['core.voice.handoff.answer'](
          {
            target,
            sessionId,
            handoffId: '22222222-2222-4222-8222-222222222222',
            answer: 'send',
            login: forged,
          },
          context,
        );
        const [reply, answer] = instruction.mock.calls.map(
          ([, params]) => params,
        );
        return [
          VoiceAgentReplyParamsSchema.parse(reply).login,
          VoiceHandoffAnswerParamsSchema.parse(answer).login,
        ];
      };
      const service = { claudeLogin: 'shell', serviceLogins: true };
      await expect(recorded()).resolves.toEqual([service, service]);
      agentCustody = 'electron';
      const app = { claudeLogin: 'shell' };
      await expect(recorded()).resolves.toEqual([app, app]);
      revision -= 1;
      await expect(recorded()).resolves.toEqual([undefined, undefined]);
    });
  });
}
