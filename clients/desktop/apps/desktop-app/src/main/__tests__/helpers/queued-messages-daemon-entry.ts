import { join } from 'node:path';
import { createFakeSecretProtection } from '@canopy/core-runtime/platform/testing';
import { startCanopyDaemon } from '../../../../../core-daemon/src/daemon';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { holdStarts, releaseStarts } from './queued-messages-model';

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
  clientInstanceId: 'queued-messages-person',
  authorityId: 'daemon',
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};

const read = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Missing ${name}`);
  return value;
};

async function run(): Promise<void> {
  const root = read('QUEUED_MESSAGES_ROOT');
  const { projectId, worktreeId } = JSON.parse(
    read('QUEUED_MESSAGES_SCOPE'),
  ) as {
    projectId: string;
    worktreeId: string;
  };
  const daemon = await startCanopyDaemon({
    dataRoot: join(root, 'data'),
    secureDataRoot: join(root, 'secure'),
    runtimeMode: 'dev',
    buildVersion: 'test',
    brandId: 'canopy',
    coworkManagedDirName: '.canopy',
    toolsNamespace: 'canopy',
    githubCredentialIdentity: { brandId: 'canopy', build: 'development' },
    environment: { HOME: root, PATH: process.env.PATH },
    ownerSecret: Buffer.from(read('QUEUED_MESSAGES_SECRET'), 'hex'),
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

  process.on('message', (message: { kind: string }) => {
    switch (message.kind) {
      case 'hold starts':
        holdStarts();
        return;
      case 'release starts':
        releaseStarts();
        return;
      case 'statuses':
        void statuses().then((value) =>
          process.send?.({ kind: 'statuses', value }),
        );
        return;
      default:
        throw new Error(`Unknown request ${message.kind}`);
    }
  });
  const { endpoint, tokenRef } = daemon.descriptor;
  process.send?.({ kind: 'ready', path: endpoint.path, tokenRef });
}

run().catch((error: unknown) => {
  process.stderr.write(`${String((error as Error).stack)}\n`);
  process.exit(1);
});
