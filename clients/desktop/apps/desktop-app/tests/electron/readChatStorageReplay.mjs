import '../../src/main/lib/chat-storage-host-ports.ts';
import { openReplayedChatScope } from '../../../../packages/core-runtime/src/node/chat/storage/chat-delta-journal/reader.ts';
import { assertChatStorageIndexes } from '../../src/main/lib/chat-storage-v2.ts';

const REPLAY_ATTEMPTS = 6;

async function readMessages(view, chatId) {
  const log = view.transcript(chatId);
  const messages = [];
  for await (const message of log.iterate(chatId)) messages.push(message);
  const committedIds = new Set(messages.map((message) => message.id));
  for (const message of await log.activeMessages(chatId))
    if (!committedIds.has(message.id)) messages.push(message);
  return messages;
}

async function readStream(view, target) {
  const rows = [];
  let before;
  for (;;) {
    const page = await view.stream(
      { kind: 'delegation', ...target },
      before === undefined ? {} : { before },
    );
    rows.unshift(...page.rows);
    if (page.nextBefore === undefined) return rows;
    before = page.nextBefore;
  }
}

async function readScope({ directory, scopeId, chats, streams = [] }) {
  const view = await openReplayedChatScope(
    { directory, scopeId },
    assertChatStorageIndexes,
  );
  try {
    const chatIds =
      chats === 'tabs'
        ? view.indexes.live.tabs
            .filter((tab) => tab.kind !== 'file')
            .map((tab) => tab.id)
        : chats;
    const messages = {};
    for (const chatId of chatIds)
      messages[chatId] = await readMessages(view, chatId);
    const streamRows = [];
    const streamDescriptors = [];
    for (const target of streams) {
      streamRows.push(await readStream(view, target));
      streamDescriptors.push(
        (await view.descriptor({ kind: 'delegation', ...target })) ?? null,
      );
    }
    return {
      indexes: view.indexes,
      messages,
      streams: streamRows,
      descriptors: streamDescriptors,
    };
  } finally {
    await view.dispose();
  }
}

async function main() {
  const request = JSON.parse(process.argv[2]);
  for (let attempt = 1; ; attempt += 1) {
    try {
      process.stdout.write(JSON.stringify(await readScope(request)));
      return;
    } catch (error) {
      if (attempt >= REPLAY_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
