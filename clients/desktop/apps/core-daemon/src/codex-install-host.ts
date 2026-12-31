import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  CodexAdminJsonRpcError,
  runCheckedCodexPluginWrite,
  type CodexAdminClientOptions,
} from '@canopy/core-runtime/node/catalog/codex-admin-client';
import {
  PLUGIN_MUTATION_WAIT_MS,
  type CodexPluginCommand,
  type CodexPluginOutcome,
} from '@canopy/protocol/canopy-core';
import type { PluginMutationQueue } from './plugin-mutation';
import { sharedCodexCheckoutRoot } from './shared-codex-checkout';

type Change = Exclude<CodexPluginCommand, { kind: 'settle' }>;
type Ticket = { readonly leaseId: string; readonly ticket: string };
export interface CodexInstallHost {
  run(
    owner: Ticket,
    command: CodexPluginCommand,
    signal: AbortSignal,
  ): Promise<CodexPluginOutcome>;
}
const unavailable = { kind: 'dropped', reason: 'unavailable' } as const;
const changed = { kind: 'dropped', reason: 'changed' } as const;
const busy = { kind: 'dropped', reason: 'busy' } as const;
const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Resolve only a unique live row. Never accept a path or provider params
// across the wire, or trust a listing produced by a different app-server.
function resolveWrite(
  command: Change,
  listing: unknown,
): Record<string, unknown> | undefined {
  if (!record(listing) || !Array.isArray(listing.marketplaces)) return;
  // A broken checkout does not invalidate registrations in other markets.
  // Removal (including park) needs just the unique installed provider id.
  if (
    command.kind === 'install' &&
    (!Array.isArray(listing.marketplaceLoadErrors) ||
      listing.marketplaceLoadErrors.some(
        (error: unknown) =>
          record(error) &&
          typeof error.marketplacePath === 'string' &&
          digest(error.marketplacePath) === command.marketplace,
      ))
  )
    return;
  let match: Record<string, unknown> | undefined;
  for (const market of listing.marketplaces) {
    if (!record(market)) continue;
    const path = market.path;
    if (command.kind === 'install') {
      const identity = path === null ? market.name : path;
      if (
        typeof identity !== 'string' ||
        digest(identity) !== command.marketplace
      )
        continue;
      if (
        typeof market.name !== 'string' ||
        !Array.isArray(market.plugins) ||
        (path !== null && (typeof path !== 'string' || !isAbsolute(path)))
      )
        return;
    }
    if (!Array.isArray(market.plugins)) continue;
    for (const plugin of market.plugins) {
      if (!record(plugin)) continue;
      if (command.kind === 'uninstall') {
        if (plugin.id !== command.pluginId) continue;
        if (
          match ||
          plugin.installed !== true ||
          typeof plugin.name !== 'string'
        )
          return;
        match = { pluginId: plugin.id };
      } else {
        if (plugin.name !== command.pluginName) continue;
        if (
          match ||
          typeof plugin.id !== 'string' ||
          (command.listing && command.listing !== digest([market.name, plugin]))
        )
          return;
        match = {
          pluginName: plugin.name,
          marketplacePath: path,
          remoteMarketplaceName: path === null ? market.name : null,
        };
      }
    }
  }
  return match;
}

/** One instance per daemon queue. The answer clock never advances the FIFO.
 * Only completion of the owned child and checkout fence cleanup does. */
export function createCodexInstallHost(options: {
  readonly queue: PluginMutationQueue;
  readonly dataRoot: string;
  readonly launcher: CodexAdminClientOptions['launch'];
  readonly sharedMarketplaceGuardArgs: CodexAdminClientOptions['sharedMarketplaceGuardArgs'];
}): CodexInstallHost {
  const { queue } = options;
  const root = sharedCodexCheckoutRoot(options.dataRoot);
  const marker = join(root, `.codex-install-open-${process.pid}`);
  const reserved = new Set<string>();
  let tail = Promise.resolve();
  interface Attempt {
    answer: Promise<CodexPluginOutcome>;
    settled: Promise<void>;
    request: string;
  }
  const attempts = new WeakMap<Ticket, Map<string, Attempt>>();

  function start(
    owner: Ticket,
    command: Change,
    signal: AbortSignal,
    name: string,
  ): Attempt {
    let resolve: (value: CodexPluginOutcome) => void = () => undefined;
    const answer = new Promise<CodexPluginOutcome>((accept) => {
      resolve = accept;
    });
    const stop = new AbortController();
    const deadline = Math.min(command.sendBefore, Date.now() + 60_000);
    let sent = false;
    const cancel = (): void => {
      if (sent) return;
      stop.abort();
      resolve(unavailable);
    };
    signal.addEventListener('abort', cancel, { once: true });
    let timer = setTimeout(cancel, Math.max(0, deadline - Date.now()));
    const current = (): boolean =>
      !stop.signal.aborted &&
      !signal.aborted &&
      Date.now() < deadline &&
      queue.current(owner.leaseId, owner.ticket) === owner;
    const work = async (): Promise<CodexPluginOutcome> => {
      if (!current()) return unavailable;
      const install = command.kind === 'install';
      if (install) {
        await mkdir(root, { recursive: true });
        await writeFile(marker, String(process.pid) + '\n');
      }
      try {
        if (!current()) return unavailable;
        await runCheckedCodexPluginWrite(
          {
            launch: options.launcher,
            // The pre-send abort still fires at 60s. Allow a committed cache
            // write the full plugin mutation budget before tree teardown.
            timeoutMs: PLUGIN_MUTATION_WAIT_MS,
            sharedMarketplaceGuardArgs: options.sharedMarketplaceGuardArgs,
            clientInfo: { name: 'canopy-core-daemon', version: '1' },
          },
          {
            method: install ? 'plugin/install' : 'plugin/uninstall',
            beforeSend(listing) {
              const params = resolveWrite(command, listing);
              if (!params || !current())
                throw new Error('The checked plugin changed.');
              sent = true;
              clearTimeout(timer);
              timer = setTimeout(
                () => resolve({ kind: 'unknown', pending: true }),
                30_000,
              );
              return params;
            },
          },
          stop.signal,
        );
        return { kind: 'answered' };
      } catch (error) {
        if (!sent) return changed;
        if (error instanceof CodexAdminJsonRpcError)
          return { kind: 'failed', code: error.code };
        return { kind: 'unknown', pending: false };
      } finally {
        if (install) await rm(marker, { force: true }).catch(() => undefined);
      }
    };
    reserved.add(name);
    tail = tail
      .then(work)
      .catch(() => unavailable)
      .then((outcome) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        reserved.delete(name);
        resolve(outcome);
      });
    queue.drainBeforeHandoff(tail);
    return { answer, settled: tail, request: JSON.stringify(command) };
  }

  return {
    async run(ticket, command, signal) {
      const owner = queue.current(ticket.leaseId, ticket.ticket);
      if (!owner || signal.aborted) return unavailable;
      const history = attempts.get(owner) ?? new Map<string, Attempt>();
      const previous = history.get(command.attemptId);
      if (command.kind === 'settle') {
        if (!previous) return unavailable;
        await previous.settled;
        return { kind: 'answered' };
      }
      if (previous)
        return previous.request === JSON.stringify(command)
          ? previous.answer
          : changed;
      const name = (
        command.kind === 'install'
          ? command.pluginName
          : (command.pluginId.split('@')[0] ?? '')
      ).toLowerCase();
      if (!name || history.size >= 256 || reserved.has(name)) return busy;
      const attempt = start(owner, command, signal, name);
      history.set(command.attemptId, attempt);
      attempts.set(owner, history);
      return attempt.answer;
    },
  };
}
