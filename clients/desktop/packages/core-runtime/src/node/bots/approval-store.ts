import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isStorageOutcomeUnknownError } from '../../storage/outcome-unknown';
import {
  BOT_APPROVALS_VERSION,
  BOT_MODE_EXCEPTIONS_VERSION,
  BOT_UPLOAD_RULES_VERSION,
  BotApprovalFileSchema,
  BotModeExceptionsFileSchema,
  BotUploadRulesFileSchema,
  type BotApprovalRemoveRuleParams,
  type BotApprovalRemoveRuleResult,
  type BotApprovalRequest,
  type BotApprovalRow,
  type BotModeException,
  type BotUploadRule,
} from '@canopy/protocol/canopy-core';
import {
  addBotModeException,
  addBotUploadRule,
  removeBotRule,
  answerApproval,
  claimApproval,
  markApprovalNoticesDelivered,
  normalizeApprovals,
  resolveApproval,
  type BotApprovalAnswer,
  type BotApprovalClaim,
  type BotApprovalResolution,
} from './approvals';
import {
  renameBotFile,
  withBotRegistryFileLock,
  writeBotFileAtomically,
} from './registry-store';

export class BotApprovalStoreError extends Error {
  constructor(readonly outcomeUnknown: boolean) {
    super('Bot approvals are unavailable');
    this.name = 'BotApprovalStoreError';
  }
}

export interface BotApprovalStoreDependencies {
  filePath: string;
  exceptionsFilePath?: string;
  uploadRulesFilePath?: string;
  now: () => Date;
  log: (message: string, error: unknown) => void;
  newId?: () => string;
  syncDirectory?: (directoryPath: string) => Promise<void>;
  writeAtomically?: (filePath: string, contents: string) => Promise<void>;
}

export interface BotApprovalStore {
  resolve(
    request: BotApprovalRequest,
    toolUseId: string | null,
  ): Promise<BotApprovalResolution>;
  claim(
    request: Parameters<typeof claimApproval>[1],
  ): Promise<BotApprovalClaim>;
  answer(
    request: Parameters<typeof answerApproval>[1],
  ): Promise<BotApprovalAnswer>;
  list(): Promise<BotApprovalRow[]>;
  exceptions(): Promise<BotModeException[]>;
  uploadRules(): Promise<BotUploadRule[]>;
  removeRule(
    target: BotApprovalRemoveRuleParams['rule'],
  ): Promise<BotApprovalRemoveRuleResult>;
  undeliveredNotices(): Promise<{ noticeId: string; row: BotApprovalRow }[]>;
  markNoticesDelivered(noticeIds: readonly string[]): Promise<void>;
}

export function createBotApprovalStore(
  dependencies: BotApprovalStoreDependencies,
): BotApprovalStore {
  const newId =
    dependencies.newId ?? ((): string => `bot_approval_${randomUUID()}`);
  const write =
    dependencies.writeAtomically ??
    ((filePath: string, contents: string): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
        syncDirectory: dependencies.syncDirectory,
      }));
  const exceptionsFilePath =
    dependencies.exceptionsFilePath ??
    join(dirname(dependencies.filePath), 'bot-mode-exceptions.json');
  const uploadRulesFilePath =
    dependencies.uploadRulesFilePath ??
    join(dirname(dependencies.filePath), 'bot-upload-rules.json');
  const newRuleId = (): string => `bot_upload_rule_${randomUUID()}`;
  let queue: Promise<void> = Promise.resolve();

  function log(message: string, error: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {}
  }

  async function readChecked<T>(
    file: {
      path: string;
      label: string;
      version: number;
      parse: (decoded: unknown) => T | undefined;
    },
    empty: T,
    setAside = true,
  ): Promise<T> {
    let contents: string;
    try {
      contents = await readFile(file.path, 'utf8');
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return empty;
      log(`Could not read ${file.label}`, error);
      throw new BotApprovalStoreError(false);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(contents);
    } catch {
      decoded = undefined;
    }
    const parsed = file.parse(decoded);
    if (parsed !== undefined) return parsed;
    const version =
      typeof decoded === 'object' && decoded !== null && 'version' in decoded
        ? decoded.version
        : undefined;
    if (typeof version === 'number' && version > file.version) {
      log(`${file.label} use a newer version`, new Error(String(version)));
      throw new BotApprovalStoreError(false);
    }
    if (!setAside) {
      log(`Could not read garbled ${file.label}`, undefined);
      throw new BotApprovalStoreError(false);
    }
    try {
      await renameBotFile(
        file.path,
        join(
          dirname(file.path),
          `${basename(file.path, '.json')}.corrupt-${dependencies.now().getTime()}.json`,
        ),
      );
      log(`Set aside corrupt ${file.label}`, undefined);
    } catch (error) {
      log(`Could not set aside corrupt ${file.label}`, error);
    }
    throw new BotApprovalStoreError(false);
  }

  const load = (): Promise<BotApprovalRow[]> =>
    readChecked(
      {
        path: dependencies.filePath,
        label: 'Bot approvals',
        version: BOT_APPROVALS_VERSION,
        parse: (decoded) =>
          BotApprovalFileSchema.safeParse(decoded).data?.approvals,
      },
      [],
    );

  const loadExceptions = (setAside = true): Promise<BotModeException[]> =>
    readChecked(
      {
        path: exceptionsFilePath,
        label: 'Bot mode exceptions',
        version: BOT_MODE_EXCEPTIONS_VERSION,
        parse: (decoded) =>
          BotModeExceptionsFileSchema.safeParse(decoded).data?.exceptions,
      },
      [],
      setAside,
    );

  const loadUploadRules = (setAside = true): Promise<BotUploadRule[]> =>
    readChecked(
      {
        path: uploadRulesFilePath,
        label: 'Bot upload rules',
        version: BOT_UPLOAD_RULES_VERSION,
        parse: (decoded) =>
          BotUploadRulesFileSchema.safeParse(decoded).data?.rules,
      },
      [],
      setAside,
    );

  async function writeChecked(
    path: string,
    label: string,
    file: { success: boolean; error?: unknown },
    contents: unknown,
  ): Promise<void> {
    if (!file.success) {
      log(`Refused an invalid ${label} write`, file.error);
      throw new BotApprovalStoreError(false);
    }
    try {
      await write(path, `${JSON.stringify(contents, null, 2)}\n`);
    } catch (error) {
      log(`Could not durably write ${label}`, error);
      throw new BotApprovalStoreError(isStorageOutcomeUnknownError(error));
    }
  }

  async function save(rows: readonly BotApprovalRow[]): Promise<void> {
    const contents = { version: BOT_APPROVALS_VERSION, approvals: rows };
    await writeChecked(
      dependencies.filePath,
      'Bot approvals',
      BotApprovalFileSchema.safeParse(contents),
      contents,
    );
  }

  async function saveExceptions(
    exceptions: readonly BotModeException[],
  ): Promise<void> {
    const contents = { version: BOT_MODE_EXCEPTIONS_VERSION, exceptions };
    await writeChecked(
      exceptionsFilePath,
      'Bot mode exceptions',
      BotModeExceptionsFileSchema.safeParse(contents),
      contents,
    );
  }

  async function saveUploadRules(
    rules: readonly BotUploadRule[],
  ): Promise<void> {
    const contents = { version: BOT_UPLOAD_RULES_VERSION, rules };
    await writeChecked(
      uploadRulesFilePath,
      'Bot upload rules',
      BotUploadRulesFileSchema.safeParse(contents),
      contents,
    );
  }

  function locked<T>(body: (now: Date) => Promise<T>): Promise<T> {
    const attempt = (): Promise<T> =>
      withBotRegistryFileLock(dependencies.filePath, () =>
        body(dependencies.now()),
      ).catch((error: unknown) => {
        if (error instanceof BotApprovalStoreError) throw error;
        log('Bot approvals call failed', error);
        throw new BotApprovalStoreError(false);
      });
    const result = queue.then(attempt, attempt);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function run<T>(
    transition: (
      rows: BotApprovalRow[],
      now: Date,
    ) => { rows: BotApprovalRow[]; result: T },
  ): Promise<T> {
    return locked(async (now) => {
      const rows = normalizeApprovals(await load(), now);
      const next = transition(rows, now);
      if (JSON.stringify(next.rows) !== JSON.stringify(rows))
        await save(next.rows);
      return next.result;
    });
  }

  function answer(
    request: Parameters<typeof answerApproval>[1],
  ): Promise<BotApprovalAnswer> {
    if (request.alwaysAllow !== true)
      return run((rows, now) => answerApproval(rows, request, now));
    return locked(async (now) => {
      const rows = normalizeApprovals(await load(), now);
      const next = answerApproval(rows, request, now);
      const result = next.result;
      if (result.kind !== 'ok') {
        if (JSON.stringify(next.rows) !== JSON.stringify(rows))
          await save(next.rows);
        return result;
      }
      const notEligible = (): BotApprovalAnswer => {
        const row = rows.find((r) => r.approvalId === request.approvalId);
        if (row !== undefined) return { kind: 'not_eligible', row };
        throw new BotApprovalStoreError(false);
      };
      if (result.row.upload !== undefined) {
        const rules = await loadUploadRules();
        const added = addBotUploadRule(rules, result.row, now, newRuleId);
        if (added === null) return notEligible();
        if (JSON.stringify(next.rows) !== JSON.stringify(rows))
          await save(next.rows);
        if (added.length !== rules.length)
          await saveUploadRules(added).catch(() => {
            throw new BotApprovalStoreError(true);
          });
        return result;
      }
      const exceptions = await loadExceptions();
      const added = addBotModeException(exceptions, result.row, now);
      if (added === null) return notEligible();
      if (JSON.stringify(next.rows) !== JSON.stringify(rows))
        await save(next.rows);
      if (added.length !== exceptions.length)
        await saveExceptions(added).catch(() => {
          throw new BotApprovalStoreError(true);
        });
      return result;
    });
  }

  return {
    resolve: (request, toolUseId) =>
      run((rows, now) =>
        resolveApproval(rows, request, { now, newId, toolUseId }),
      ),
    claim: (request) => run((rows, now) => claimApproval(rows, request, now)),
    answer,
    list: () => run((rows) => ({ rows, result: rows })),
    exceptions: () => loadExceptions(false),
    uploadRules: () => loadUploadRules(false),
    removeRule: (target) =>
      locked(async () => {
        const [exceptions, rules] = await Promise.all([
          loadExceptions(),
          loadUploadRules(),
        ]);
        const next = removeBotRule(exceptions, rules, target);
        if (!next.removed) return { kind: 'not_found' };
        if (target.kind === 'upload') await saveUploadRules(next.rules);
        else await saveExceptions(next.exceptions);
        return { kind: 'removed' };
      }),
    undeliveredNotices: () =>
      run((rows) => ({
        rows,
        result: rows.flatMap((row) =>
          row.notices
            .filter((notice) => notice.deliveredAt === null)
            .map((notice) => ({ noticeId: notice.noticeId, row })),
        ),
      })),
    markNoticesDelivered: (noticeIds) =>
      run((rows, now) => ({
        rows: markApprovalNoticesDelivered(rows, noticeIds, now),
        result: undefined,
      })),
  };
}
