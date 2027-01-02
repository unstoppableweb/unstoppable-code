import {
  readChatSecretPresence,
  type ChatSecretPresenceScope,
} from '@canopy/core-runtime/node/agent/secrets';

export async function canShowReplyWithoutApp(
  dataRoot: string,
  scope: ChatSecretPresenceScope,
): Promise<boolean> {
  const { current, allChats, files, ambient } = await readChatSecretPresence({
    dataRoot,
    scope,
  });
  return [current, allChats, files, ambient].every(
    (value) => value === 'absent',
  );
}
