import { readFile } from 'node:fs/promises';
import {
  createDefaultBotRecord,
  parseRegistryFile,
  withBotFileLock,
} from '@canopy/core-runtime/node/bots/registry-store';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import { join } from 'node:path';
import type { LabsChoicesBotsGate } from '@canopy/core-runtime/node/bots/labs-gate';
import type {
  WithWatcherBotFenceLock,
  WatcherBotFenceCheckResult,
} from '@canopy/core-runtime/node/initiated-work/watcher-store';

export function createWatcherBotFenceLock(
  dataRoot: string,
  gate: LabsChoicesBotsGate,
  guard?: <T>(run: () => Promise<T>) => Promise<T>,
): WithWatcherBotFenceLock {
  const botsFilePath = join(dataRoot, 'bots.json');
  return (fences, runUnderFence) =>
    withBotFileLock(botsFilePath, async () => {
      const evaluate = async (): Promise<WatcherBotFenceCheckResult> => {
        const needsGateOrRegistry = fences.some(
          (fence) =>
            fence.botId !== APP_ADVISOR_BOT_ID || fence.primary !== undefined,
        );
        if (!needsGateOrRegistry) return { status: 'ok' };
        let gateState: 'enabled' | 'disabled' | 'unavailable';
        try {
          gateState = gate.refreshState
            ? await gate.refreshState()
            : (await gate.refresh())
              ? 'enabled'
              : 'disabled';
        } catch {
          return {
            status: 'unavailable',
            message: 'Bot experiment state could not be read.',
          };
        }
        if (gateState === 'unavailable') {
          return {
            status: 'unavailable',
            message: 'Bot experiment state is unavailable.',
          };
        }
        if (gateState !== 'enabled') {
          return { status: 'mismatch', failed: fences };
        }
        let raw: string | null;
        try {
          raw = await readFile(botsFilePath, 'utf8');
        } catch (error: unknown) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 'ENOENT'
          ) {
            raw = null;
          } else {
            return {
              status: 'unavailable',
              message: 'Bot registry could not be read.',
            };
          }
        }
        const records = new Map<
          string,
          ReturnType<typeof createDefaultBotRecord>
        >();
        if (raw === null) {
          const defaultBot = createDefaultBotRecord();
          records.set(defaultBot.botId, defaultBot);
        } else {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(raw);
          } catch {
            return {
              status: 'unavailable',
              message: 'Bot registry is unreadable.',
            };
          }
          const parsed = parseRegistryFile(parsedJson);
          if (parsed.kind !== 'valid') {
            return {
              status: 'unavailable',
              message: 'Bot registry is unreadable.',
            };
          }
          for (const record of parsed.records) {
            records.set(record.botId, record);
          }
          if (!records.has(APP_ADVISOR_BOT_ID)) {
            const defaultBot = createDefaultBotRecord();
            records.set(defaultBot.botId, defaultBot);
          }
        }
        const failed = [];
        for (const fence of fences) {
          if (!isBotId(fence.botId)) {
            failed.push(fence);
            continue;
          }
          if (
            fence.botId === APP_ADVISOR_BOT_ID &&
            fence.primary === undefined
          ) {
            continue;
          }
          const record = records.get(fence.botId);
          if (!record) {
            failed.push(fence);
            continue;
          }
          if (
            fence.botId !== APP_ADVISOR_BOT_ID &&
            (record.kind !== 'custom' || !isBotLive(record))
          ) {
            failed.push(fence);
            continue;
          }
          if (
            fence.primary !== undefined &&
            (record.primaryChatId !== fence.primary.chatId ||
              record.primaryRevision !== fence.primary.revision)
          ) {
            failed.push(fence);
          }
        }
        return failed.length > 0
          ? { status: 'mismatch', failed }
          : { status: 'ok' };
      };
      const run = (): ReturnType<typeof runUnderFence> =>
        evaluate().then(runUnderFence);
      return guard ? guard(run) : run();
    });
}
