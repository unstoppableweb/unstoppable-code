import { join } from 'node:path';
import { isRecord } from '../type-guards';
import {
  createRemoteControlFileStore,
  type RemoteControlFileStore,
  type RemoteControlFileStoreOptions,
} from './store';

const IDS = [
  'deviceId',
  'pairedAt',
  'commandId',
  'workspaceId',
  'worktreeId',
  'chatId',
] as const;
export type RemoteChatOrigin = Record<(typeof IDS)[number], string> & {
  created: boolean;
};
export interface RemoteChatOriginFile {
  version: 1;
  chats: RemoteChatOrigin[];
}

const isId = (value: unknown): boolean =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;

const isOrigin = (value: unknown): value is RemoteChatOrigin =>
  isRecord(value) &&
  Object.keys(value).length === IDS.length + 1 &&
  IDS.every((name) => isId(value[name])) &&
  typeof value.created === 'boolean';

const isOriginFile = (value: unknown): value is RemoteChatOriginFile =>
  isRecord(value) &&
  Object.keys(value).length === 2 &&
  value.version === 1 &&
  Array.isArray(value.chats) &&
  value.chats.every(isOrigin);

export type RemoteChatOriginStore =
  RemoteControlFileStore<RemoteChatOriginFile>;

export function createRemoteChatOriginStore(
  options: RemoteControlFileStoreOptions,
): RemoteChatOriginStore {
  return createRemoteControlFileStore(options, {
    name: join('remote-control', 'chats.json'),
    empty: { version: 1, chats: [] },
    check: (value) => (isOriginFile(value) ? value : null),
  });
}
