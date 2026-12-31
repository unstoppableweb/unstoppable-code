import type { CloudProjectLinkErrorCode } from '@canopy/desktop-shared/types';
import type {
  CloudProjectClient,
  CloudProjectCredentials,
  CloudProjectRequestContext,
} from './cloud-project-client';

export class BindingStop extends Error {
  constructor(readonly code: CloudProjectLinkErrorCode) {
    super(code);
    this.name = 'BindingStop';
  }
}

export interface CloudProjectConsent {
  isActiveAccount(accountId: string): Promise<boolean>;
  isSharing(): Promise<boolean>;
}

export interface CloudProjectSessionAccount {
  accountId: string;
  credentials: CloudProjectCredentials;
}

type SessionArguments<A extends readonly unknown[]> = A extends readonly [
  ...infer Head,
  (CloudProjectRequestContext | undefined)?,
]
  ? Head
  : never;

export type FencedCloudProjectClient = {
  [K in keyof CloudProjectClient]: (
    ...args: SessionArguments<Parameters<CloudProjectClient[K]>>
  ) => ReturnType<CloudProjectClient[K]>;
};

export interface CloudProjectFence {
  open(account: CloudProjectSessionAccount): FencedCloudProjectClient;
  require(accountId: string, options?: { sharing?: boolean }): Promise<void>;
}

export function createCloudProjectFence(
  client: CloudProjectClient,
  consent: CloudProjectConsent,
): CloudProjectFence {
  const require = async (
    accountId: string,
    options: { sharing?: boolean } = {},
  ): Promise<void> => {
    if (
      !(await consent.isActiveAccount(accountId)) ||
      (options.sharing !== false && !(await consent.isSharing()))
    )
      throw new BindingStop('unavailable');
  };
  const open = ({
    accountId,
    credentials,
  }: CloudProjectSessionAccount): FencedCloudProjectClient => {
    const context: CloudProjectRequestContext = {
      credentials,
      beforeRequest: () => require(accountId),
    };
    const send = async <T>(request: () => Promise<T>): Promise<T> => {
      await require(accountId);
      return request();
    };
    return {
      match: (request) => send(() => client.match(request, context)),
      create: (request) => send(() => client.create(request, context)),
      manifest: (projectId) => send(() => client.manifest(projectId, context)),
      updateManifest: (projectId, request) =>
        send(() => client.updateManifest(projectId, request, context)),
      claim: (projectId, request) =>
        send(() => client.claim(projectId, request, context)),
      complete: (instanceId, claim) =>
        send(() => client.complete(instanceId, claim, context)),
      selection: (instanceId) =>
        send(() => client.selection(instanceId, context)),
      updateSelection: (instanceId, selection) =>
        send(() => client.updateSelection(instanceId, selection, context)),
      events: (projectId, after) =>
        send(() => client.events(projectId, after, context)),
      list: (device) => send(() => client.list(device, context)),
      detach: (instanceId, fence) =>
        send(() => client.detach(instanceId, fence, context)),
    };
  };
  return { open, require };
}
