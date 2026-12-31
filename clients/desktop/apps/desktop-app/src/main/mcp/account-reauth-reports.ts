import {
  MCP_ACCOUNT_REAUTH_MARKS_MAX,
  McpAccountReauthMarkSchema,
  type McpAccountReauthMark,
  type McpAccountReauthReport,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { peekCanopyCloudAccountId } from '../lib/canopy-cloud-account-store';
import { reportAccountMcpReauthInDaemon } from '../lib/daemon-mcp-account-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  clearAccountMcpReauthMarks,
  listAccountMcpReauthMarks,
  setAccountMcpReauthListener,
} from './account-route-status';

const pending = new Map<string, McpAccountReauthMark>();
let deliveredTo: ElectronDaemonClient | undefined;
let running: Promise<boolean> | undefined;

function needsDelivery(): boolean {
  return (
    pending.size > 0 || deliveredTo === undefined || deliveredTo.signal.aborted
  );
}

function isReportable(mark: McpAccountReauthMark): boolean {
  return McpAccountReauthMarkSchema.safeParse(mark).success;
}

function currentMarks(accountId: string): McpAccountReauthMark[] {
  return listAccountMcpReauthMarks(accountId).filter(isReportable);
}

function hasMarks(): boolean {
  const accountId = peekCanopyCloudAccountId();
  return (
    pending.size > 0 ||
    (typeof accountId === 'string' && currentMarks(accountId).length > 0)
  );
}

function buildReport(
  replace: boolean,
  accountId: string,
  changes: readonly McpAccountReauthMark[],
): McpAccountReauthReport {
  const marks = replace
    ? [
        ...changes.filter((mark) => !mark.reauthRequired),
        ...currentMarks(accountId),
      ]
    : [...changes];
  return { replace, marks: marks.slice(0, MCP_ACCOUNT_REAUTH_MARKS_MAX) };
}

async function deliver(): Promise<boolean> {
  while (needsDelivery()) {
    if (!peekCanopyCloudAccountId()) {
      pending.clear();
      deliveredTo = undefined;
      return true;
    }
    let sent: [string, McpAccountReauthMark][] = [];
    const client = await reportAccountMcpReauthInDaemon(
      (session, accountId) => {
        sent = Array.from(pending).slice(0, MCP_ACCOUNT_REAUTH_MARKS_MAX);
        return buildReport(
          session !== deliveredTo,
          accountId,
          sent.map(([, mark]) => mark),
        );
      },
    );
    if (client === null) return false;
    deliveredTo = client;
    for (const [key, mark] of sent)
      if (pending.get(key) === mark) pending.delete(key);
  }
  return true;
}

function flush(): Promise<boolean> {
  running ??= deliver()
    .catch((error: unknown): boolean => {
      deliveredTo = undefined;
      logMainProcessWarn('MCP sign-in marks not reported', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    })
    .finally((): void => {
      running = undefined;
    });
  return running;
}

setAccountMcpReauthListener((mark): void => {
  if (!isReportable(mark)) return;
  pending.set(
    JSON.stringify([mark.serverId, mark.configId, mark.routeId]),
    mark,
  );
  void flush();
});

export function unconfirmedAccountMcpReauthReport(
  accountId: string,
): McpAccountReauthReport | undefined {
  if (!needsDelivery()) return undefined;
  const report = buildReport(
    deliveredTo === undefined || deliveredTo.signal.aborted,
    accountId,
    Array.from(pending.values()),
  );
  void flush();
  return report;
}

export function resendAccountMcpReauthMarks(): void {
  if (hasMarks() && needsDelivery()) void flush();
}

export function dropAccountMcpReauthMarks(): void {
  clearAccountMcpReauthMarks();
  pending.clear();
  deliveredTo = undefined;
}
