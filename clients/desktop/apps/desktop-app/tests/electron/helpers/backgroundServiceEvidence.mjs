import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { require as tsRequire } from 'tsx/cjs/api';

const LOG_FILES = {
  'main.log': ['logs/main.old.log', 'logs/main.log'],
  'background-service.log': [
    'logs/background-service.log.1',
    'logs/background-service.log',
  ],
  'background service start times': [
    'agent-observability/diagnostics/core-daemon-startup.jsonl',
  ],
};
const MAIN_LOG = 'main.log';
const PRINTED_MAIN_LOG_ENTRIES = 150;
const PRINTED_LINES = 200;
const PRINTED_ENTRY_CHARS = 800;
const LATE_RECOVERY_WATCH_MS = 15_000;
const PAGE_READ_MS = 3_000;

export async function recordBackgroundServiceStatus(window) {
  await window.evaluate(async () => {
    const seen = [];
    window.backgroundServiceStatuses = seen;
    const record = (status) =>
      seen.push({
        at: new Date().toISOString(),
        sequence: status.sequence,
        state: status.state,
        reason: status.reason,
        retry: status.retry,
        recovery: status.recovery,
        settingsHeld: status.settingsHeld,
        operationTrackingLost: status.operationTrackingLost,
      });
    window.api.backgroundService.onStatusChanged(record);
    record(await window.api.backgroundService.getStatus());
  });
}

async function readFromPage(page, read, otherwise) {
  if (!page) return otherwise;
  let timer;
  try {
    return await Promise.race([
      page.evaluate(read),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(otherwise), PAGE_READ_MS);
      }),
    ]);
  } catch {
    return otherwise;
  } finally {
    clearTimeout(timer);
  }
}

const readStatuses = (page) =>
  readFromPage(page, () => window.backgroundServiceStatuses ?? [], []);

export const readBackgroundServiceStatus = (page) =>
  readFromPage(page, () => window.api.backgroundService.getStatus());

async function watchForLateRecovery(window) {
  const deadline = Date.now() + LATE_RECOVERY_WATCH_MS;
  let statuses = await readStatuses(window);
  while (statuses.at(-1)?.state === 'unavailable' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const next = await readStatuses(window);
    if (next.length === 0) break;
    statuses = next;
  }
  return statuses;
}

function redactor(owner) {
  const { redactSecrets } = tsRequire(
    '@canopy/protocol/secret-redaction',
    import.meta.url,
  );
  const roots = [
    [owner, '<test-root>'],
    [process.cwd(), '<repo>'],
    [os.homedir(), '<user-home>'],
  ].filter(([root]) => root);
  return (text) =>
    redactSecrets(
      roots.reduce(
        (current, [root, name]) => current.split(root).join(name),
        text,
      ),
    ).replace(/[a-fA-F0-9]{32,}/g, '<redacted-hex>');
}

function readLog(userDataDir, files) {
  const present = files
    .map((file) => path.join(userDataDir, file))
    .filter((file) => existsSync(file));
  return present.length === 0
    ? undefined
    : present.map((file) => readFileSync(file, 'utf8')).join('');
}

function printable(name, text) {
  const entries =
    name === MAIN_LOG
      ? text
          .split(/\n(?=\[\d{4}-\d{2}-\d{2} )/)
          .slice(-PRINTED_MAIN_LOG_ENTRIES)
      : text.trimEnd().split('\n').slice(-PRINTED_LINES);
  return entries
    .map((entry) =>
      entry.length <= PRINTED_ENTRY_CHARS
        ? entry
        : `${entry.slice(0, PRINTED_ENTRY_CHARS)}…`,
    )
    .join('\n');
}

export async function attachBackgroundServiceEvidence(
  testInfo,
  { window, owner, userDataDir, retryClickedAt, statusAtFailure },
) {
  const failedAt = new Date().toISOString();
  const report = async (name, text, contentType) => {
    await testInfo.attach(name, { body: text, contentType });
    process.stdout.write(
      `[background service evidence] ${name}\n${printable(name, text)}\n`,
    );
  };
  try {
    const statuses = retryClickedAt
      ? await watchForLateRecovery(window)
      : await readStatuses(window);
    const redact = redactor(owner);
    await report(
      'background service timeline',
      redact(
        [
          { event: 'try-again-clicked', at: retryClickedAt ?? null },
          { event: 'test-failed', at: failedAt, ...statusAtFailure },
          ...statuses.map((status) => ({ event: 'status', ...status })),
          { event: 'watch-ended', at: new Date().toISOString() },
        ]
          .map((entry) => JSON.stringify(entry))
          .join('\n'),
      ),
      'application/x-ndjson',
    );
    for (const [name, files] of Object.entries(LOG_FILES)) {
      const text = readLog(userDataDir, files);
      await report(
        name,
        text === undefined ? 'No such file.' : redact(text),
        'text/plain',
      );
    }
  } catch (error) {
    process.stdout.write(
      `[background service evidence] incomplete: ${error?.name ?? 'unknown'} ${error?.code ?? ''}\n`,
    );
  }
}
