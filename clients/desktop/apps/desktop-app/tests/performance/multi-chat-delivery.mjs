import { isPersistedChatMessage } from '@canopy/core-runtime/node/chat/storage/persisted-chat-message-validation';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const EXAMPLES = 5;
const SAVE_TIMEOUT_MS = 60_000;
const SAVE_POLL_MS = 1_000;

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function savedOutput(block, toolOutputDir) {
  const ref = block.fullOutputRef;
  if (!ref) return block.output ?? '';
  if (
    ref.version !== 1 ||
    ref.mediaType !== 'text/plain' ||
    !['utf-8', 'utf-16le'].includes(ref.encoding) ||
    !/^[a-f0-9]{64}$/.test(ref.sha256) ||
    ref.artifactId !== `sha256-v1-${ref.sha256}`
  )
    return null;
  const outputPath = path.join(toolOutputDir, `${ref.artifactId}.txt`);
  if (!existsSync(outputPath)) return null;
  const bytes = readFileSync(outputPath);
  if (bytes.length !== ref.byteLength || sha256(bytes) !== ref.sha256)
    return null;
  return bytes.toString(ref.encoding);
}

export function multiChatUserMessage(chat) {
  return `[${chat.marker}] Stream the ${chat.providerType} workload for ${chat.key}.`;
}

export function expectedClaudeDelivery({
  chat,
  steps,
  readOutput,
  gatePayload,
}) {
  const expected = [{ key: `user:${multiChatUserMessage(chat)}`, rank: 0 }];
  steps.forEach((step, index) => {
    expected.push({ key: `assistant:${step.text}`, rank: 1 + index * 2 });
    for (const call of step.toolCalls ?? []) {
      const rank = 2 + index * 2;
      expected.push({
        key: `call:${call.id}`,
        rank,
        role: 'assistant',
        toolName: call.name,
        input: call.input,
      });
      expected.push({
        key: `result:${call.id}`,
        rank,
        role: 'system',
        toolName: '',
        digest: sha256(
          call.name === 'Read'
            ? readOutput
            : `performance gate ${index} passed: ${gatePayload}`,
        ),
      });
    }
  });
  return expected;
}

export function expectedCodexDelivery({ chat, chunks }) {
  const expected = [{ key: `user:${multiChatUserMessage(chat)}`, rank: 0 }];
  const items = chunks
    .flatMap((chunk) => chunk.notifications)
    .filter(({ method }) => method === 'item/completed')
    .map(({ params }) => params.item);
  items.forEach((item, index) => {
    const rank = index + 1;
    if (item.type === 'agentMessage') {
      expected.push({ key: `assistant:${item.text}`, rank });
      return;
    }
    const id = `codex-${item.id}`;
    expected.push({
      key: `call:${id}`,
      rank,
      role: 'system',
      toolName: 'command',
      input: item.command,
    });
    expected.push({
      key: `result:${id}`,
      rank,
      role: 'system',
      toolName: 'command',
      digest: sha256(item.aggregatedOutput),
    });
  });
  return expected;
}

function deliveredItems(messages) {
  return messages.flatMap((message) =>
    message.blocks.flatMap((block) => {
      if (block.type === 'text')
        return [{ key: `${message.role}:${block.text}` }];
      if (block.type === 'tool_use')
        return [
          { key: `call:${block.toolUseId}`, role: message.role, call: block },
        ];
      if (block.type === 'tool_result')
        return [
          {
            key: `result:${block.toolUseId}`,
            role: message.role,
            result: block,
          },
        ];
      return [];
    }),
  );
}

function callMatches(expected, block) {
  if (block.toolName !== expected.toolName) return false;
  if (typeof expected.input === 'string') return block.input === expected.input;
  try {
    return isDeepStrictEqual(JSON.parse(block.input), expected.input);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function outputMatches(expected, block, toolOutputDir) {
  if (block.isError || block.toolName !== expected.toolName) return false;
  const output = savedOutput(block, toolOutputDir);
  return output !== null && sha256(output) === expected.digest;
}

function compareDelivery(expected, messages, toolOutputDir) {
  const wanted = new Map(expected.map((item) => [item.key, item]));
  const callOrder = new Map(
    expected
      .filter(({ key }) => key.startsWith('call:'))
      .map(({ key }, index) => [key, index]),
  );
  const seen = new Map();
  const problems = {
    lost: [],
    duplicated: [],
    unexpected: [],
    outOfOrder: [],
    altered: [],
  };
  const validMessages = messages.filter((message, index) => {
    if (isPersistedChatMessage(message)) return true;
    problems.altered.push(`invalid transcript row ${index + 1}`);
    return false;
  });
  let highestRank = -1;
  let latestCall = -1;
  for (const { key, call, result, role } of deliveredItems(validMessages)) {
    const item = wanted.get(key);
    if (!item) {
      problems.unexpected.push(key);
      continue;
    }
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > 1) {
      problems.duplicated.push(key);
      continue;
    }
    const beforeItsCall =
      result !== undefined && !seen.has(`call:${result.toolUseId}`);
    const callIndex = callOrder.get(key) ?? latestCall;
    if (item.rank < highestRank || beforeItsCall || callIndex < latestCall)
      problems.outOfOrder.push(key);
    highestRank = Math.max(highestRank, item.rank);
    latestCall = Math.max(latestCall, callIndex);
    if (
      role !== item.role ||
      (call && !callMatches(item, call)) ||
      (result && !outputMatches(item, result, toolOutputDir))
    )
      problems.altered.push(key);
  }
  problems.lost = expected
    .filter(({ key }) => !seen.has(key))
    .map(({ key }) => key);
  return { expected: expected.length, delivered: seen.size, problems };
}

function summarizeDelivery(results) {
  const total = (field) =>
    results.reduce((sum, { problems }) => sum + problems[field].length, 0);
  const summary = {
    chatsChecked: results.length,
    expectedItems: results.reduce((sum, { expected }) => sum + expected, 0),
    deliveredItems: results.reduce((sum, { delivered }) => sum + delivered, 0),
    lost: total('lost'),
    duplicated: total('duplicated'),
    unexpected: total('unexpected'),
    outOfOrder: total('outOfOrder'),
    altered: total('altered'),
  };
  const examples = results.flatMap(({ chat, problems }) =>
    Object.entries(problems).flatMap(([field, keys]) =>
      keys.map((key) => `${chat} ${field}: ${key.slice(0, 160)}`),
    ),
  );
  return {
    passed: examples.length === 0,
    ...summary,
    examples: examples.slice(0, EXAMPLES),
  };
}

export function numberedReadOutput(fileText) {
  return fileText
    .split('\n')
    .map((line, index) => `${index + 1}\t${line}`)
    .join('\n');
}

function readSavedMessages(transcriptPath) {
  if (!existsSync(transcriptPath)) return [];
  const saved = readFileSync(transcriptPath, 'utf8');
  return saved
    .slice(0, saved.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function checkSavedDelivery(chats) {
  return summarizeDelivery(
    chats.map(({ key, transcriptPath, expectedDelivery }) => ({
      chat: key,
      ...compareDelivery(
        expectedDelivery,
        readSavedMessages(transcriptPath),
        path.join(
          path.dirname(transcriptPath),
          'tool-output',
          path.basename(transcriptPath, '.jsonl'),
        ),
      ),
    })),
  );
}

export async function waitForSavedDelivery(chats) {
  const startedAt = performance.now();
  let result = checkSavedDelivery(chats);
  while (!result.passed && performance.now() - startedAt < SAVE_TIMEOUT_MS) {
    await delay(SAVE_POLL_MS);
    result = checkSavedDelivery(chats);
  }
  return { ...result, waitedMs: Math.round(performance.now() - startedAt) };
}

export function deliveryError(delivery) {
  if (!delivery || delivery.passed) return undefined;
  return `The saved chats do not match what the mock providers sent: ${delivery.lost} lost, ${delivery.duplicated} duplicated, ${delivery.unexpected} unexpected, ${delivery.outOfOrder} out of order, ${delivery.altered} altered. ${delivery.examples.join('; ')}`;
}
