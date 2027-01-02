import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createFakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { chatOf, LAST_FILE, model, wake } from './quit-resume-service-model';

const SIGNED_IN = {
  authenticated: true,
  accountLabel: null,
  detail: null,
  error: null,
  accountEmail: 'person@example.com',
  planType: 'max',
  accountKind: 'subscription',
} as const;

const PERSON: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'quit-resume-person',
  authorityId: 'daemon',
  interfaceKind: 'desktop',
  grants: [
    'core.chat.read',
    'core.approval.pending.read',
    'core.approval.pending.respond',
  ],
};

const read = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Missing ${name}`);
  return value;
};

const fail = (error: unknown): void => {
  process.stderr.write(`${inspect(error)}\n`, () => process.exit(1));
};

process.once('disconnect', () => process.exit(1));

async function run(): Promise<void> {
  const root = read('QUIT_RESUME_ROOT');
  const { projectId, worktreeId } = JSON.parse(read('QUIT_RESUME_SCOPE')) as {
    projectId: string;
    worktreeId: string;
  };
  for (const [session, chatId] of JSON.parse(read('QUIT_RESUME_CHATS')) as [
    string,
    string,
  ][])
    chatOf.set(session, chatId);
  const daemon = await startCanopyDaemon({
    dataRoot: join(root, 'data'),
    secureDataRoot: join(root, 'secure'),
    runtimeMode: 'dev',
    buildVersion: read('QUIT_RESUME_BUILD'),
    brandId: 'canopy',
    coworkManagedDirName: '.canopy',
    toolsNamespace: 'canopy',
    githubCredentialIdentity: { brandId: 'canopy', build: 'development' },
    environment: { HOME: root, PATH: process.env.PATH },
    ownerSecret: Buffer.from(read('QUIT_RESUME_SECRET'), 'hex'),
    agentWorker: {},
    pipelines: {},
    cloudAccount: { cloud: null },
    secretProtectionFor: () =>
      createFakeSecretProtection({ backend: 'linux_secret_service' }).port,
    providerAuthClaudeStatus: {
      probe: () => Promise.resolve(SIGNED_IN),
      hasUserSuppliedCredential: () => Promise.resolve(false),
      probeSignIn: () =>
        Promise.resolve({ status: SIGNED_IN, organization: 'orgId:person' }),
    },
  });

  const statuses = async (): Promise<object> => {
    const snapshot: unknown = await daemon.runtime.dispatcher.query(
      'core.chat.snapshot.get',
      { scope: { workspaceId: projectId, worktreeId } },
      { caller: PERSON },
    );
    const chats: unknown = Reflect.get(Object(snapshot), 'runtimeByChatId');
    return Object.fromEntries(
      Object.entries(Object(chats) as object).map(([chatId, chat]) => [
        chatId,
        Reflect.get(Object(chat), 'status') as unknown,
      ]),
    );
  };

  const allowCards = async (
    chatId: string,
    signal: AbortSignal,
  ): Promise<void> => {
    const chat = { projectId, worktreeId, chatId };
    const { frames } = await daemon.runtime.dispatcher.openStream(
      'core.approval.pending.events',
      { ...chat, cursor: null },
      { caller: PERSON, signal },
    );
    for await (const frame of frames) {
      const card = Object(
        Reflect.get(Object(frame), 'item') ?? frame,
      ) as object;
      if (Reflect.get(card, 'kind') !== 'deliver') continue;
      const requestId = String(Reflect.get(card, 'requestId'));
      process.send?.({ kind: 'card', chatId });
      await daemon.runtime.dispatcher.instruction(
        'core.approval.pending.respond',
        {
          ...chat,
          requestId,
          decision: { behavior: 'allow', scope: 'once' },
          policyRevision: Reflect.get(card, 'policyRevision') as unknown,
          _meta: { idempotencyKey: requestId },
        },
        { caller: PERSON, metadata: { idempotencyKey: requestId } },
      );
    }
  };
  model.onPrompt = (chatId, session, mode, cwd): void => {
    process.send?.({
      kind: 'prompt',
      chatId,
      session,
      mode,
      hadFiles: existsSync(join(cwd, LAST_FILE)),
    });
  };
  model.onTool = (chatId, signal): void => {
    void allowCards(chatId, signal).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  };

  process.on('message', (message: { kind: string; value?: string }) => {
    switch (message.kind) {
      case 'finish answers':
        model.finishes = true;
        return;
      case 'hold answers':
        model.finishes = false;
        return;
      case 'wake':
        wake(message.value ?? '');
        return;
      case 'statuses':
        void statuses().then((value) =>
          process.send?.({ kind: 'statuses', value }),
        );
        return;
      case 'stop':
        daemon
          .stop(message.value ?? 'stop')
          .then(() => process.exit(0))
          .catch(fail);
        return;
      default:
        throw new Error(`Unknown request ${message.kind}`);
    }
  });
  const { endpoint, tokenRef } = daemon.descriptor;
  process.send?.({ kind: 'ready', path: endpoint.path, tokenRef });
}

run().catch(fail);
