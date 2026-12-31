import { AsyncLocalStorage } from 'node:async_hooks';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  McpRefRewriteResultSchema,
  McpServerDeleteResultSchema,
  type McpRefRewriteCode,
  type McpRefRewritePhase,
  type McpRefRewriteResult,
  type McpServerDeleteResult,
} from '@canopy/protocol/canopy-core/core';

type McpCatalogOperation = 'rewrite' | 'delete';

interface Failure {
  phase: McpRefRewritePhase;
  code?: McpRefRewriteCode;
  phases: McpRefRewritePhase[];
}
interface Execution {
  operation: McpCatalogOperation;
  failures: Map<unknown, Failure>;
  active: boolean;
}
const execution = new AsyncLocalStorage<Execution>();
const dependencyCodes = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'EIO',
  'ENOSPC',
  'EROFS',
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'ENOTDIR',
  'EISDIR',
]);
const retirementPhases = new Set<McpRefRewritePhase>([
  'retirementRead',
  'removalPreflight',
  'removalRevalidation',
  'tokenClear',
  'serverUnlink',
  'indexUpdate',
]);

const OPERATIONS: Readonly<
  Record<
    McpCatalogOperation,
    {
      phase: McpRefRewritePhase;
      removalIncomplete: McpRefRewriteCode;
      signInNotCleared: McpRefRewriteCode;
      failed: string;
      invalid: string;
      incomplete: string;
    }
  >
> = {
  rewrite: {
    phase: 'rewrite',
    removalIncomplete: 'retirementFailed',
    signInNotCleared: 'retirementFailed',
    failed: 'MCP reference rewrite failed.',
    invalid: 'Invalid MCP reference rewrite request.',
    incomplete: 'MCP reference rewrite could not complete.',
  },
  delete: {
    phase: 'delete',
    removalIncomplete: 'deleteIncomplete',
    signInNotCleared: 'signInNotCleared',
    failed: 'MCP server delete failed.',
    invalid: 'Invalid MCP server delete request.',
    incomplete: 'MCP server delete could not complete.',
  },
};

type McpCatalogOutcome<Result> =
  | { ok: true; value: Result }
  | { ok: false; error: CanopyErrorPayload; legacyError: unknown }
  | { ok: false; error: CanopyErrorPayload; legacyValue: Result };

export type McpRefRewriteOutcome = McpCatalogOutcome<McpRefRewriteResult>;
export type McpServerDeleteOutcome = McpCatalogOutcome<McpServerDeleteResult>;

function removalIncompleteCode(
  operation: McpCatalogOperation,
  phase: McpRefRewritePhase,
  serverUnlinked = false,
): McpRefRewriteCode {
  const entry = OPERATIONS[operation];
  return phase === 'tokenClear' && serverUnlinked
    ? entry.signInNotCleared
    : entry.removalIncomplete;
}

export function mcpRemovalIncompleteCode(
  phase: McpRefRewritePhase,
  serverUnlinked: boolean,
): McpRefRewriteCode {
  return removalIncompleteCode(
    execution.getStore()?.operation ?? 'rewrite',
    phase,
    serverUnlinked,
  );
}

export function recordMcpRefRewriteFailure<T>(
  error: T,
  phase: McpRefRewritePhase,
  code?: McpRefRewriteCode,
  causes: readonly unknown[] = [],
): T {
  const context = execution.getStore();
  if (!context?.active || context.failures.has(error)) return error;
  const identified =
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    dependencyCodes.has(error.code);
  const phases = causes.flatMap(
    (cause) => context.failures.get(cause)?.phases ?? [],
  );
  context.failures.set(error, {
    phase,
    phases: Array.from(new Set(phases.length ? phases : [phase])),
    code:
      code ??
      (identified
        ? retirementPhases.has(phase)
          ? removalIncompleteCode(context.operation, phase)
          : 'rewriteFailed'
        : undefined),
  });
  return error;
}

export async function inMcpRefRewritePhase<T>(
  phase: McpRefRewritePhase,
  run: () => Promise<T>,
  code?: McpRefRewriteCode,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw recordMcpRefRewriteFailure(error, phase, code);
  }
}

function failurePayload(
  operation: McpCatalogOperation,
  failure?: Failure,
): CanopyErrorPayload {
  const messages = OPERATIONS[operation];
  const code = failure?.code;
  const invalid = code === 'invalidRef' || code === 'retireNotRewritten';
  const refused = code === 'removalRefused';
  const operationCode: CanopyErrorPayload['code'] = code
    ? `core.catalog.mcpServer.${code}`
    : undefined;
  return {
    kind: !code
      ? 'internal'
      : invalid || refused
        ? 'invalid_argument'
        : 'unavailable',
    message: !code
      ? messages.failed
      : refused
        ? "Couldn't delete this MCP server safely, so nothing changed. Use repair to check it and remove it."
        : invalid
          ? messages.invalid
          : messages.incomplete,
    ...(operationCode ? { code: operationCode } : {}),
    details: {
      phase: failure?.phase ?? messages.phase,
      phases: failure?.phases ?? [],
      effects: invalid || refused ? 'none' : 'unknown',
    },
    retry: { kind: 'never' },
  };
}

async function captureMcpCatalogOutcome<Result>(
  operation: McpCatalogOperation,
  validate: (value: Result) => unknown,
  run: () => Promise<Result>,
): Promise<McpCatalogOutcome<Result>> {
  const context: Execution = {
    operation,
    failures: new Map(),
    active: true,
  };
  return execution.run(
    context,
    async (): Promise<McpCatalogOutcome<Result>> => {
      try {
        const value = await run();
        try {
          validate(value);
        } catch {
          return {
            ok: false,
            legacyValue: value,
            error: failurePayload(operation, {
              phase: 'result',
              phases: ['result'],
            }),
          };
        }
        return { ok: true, value };
      } catch (legacyError) {
        return {
          ok: false,
          legacyError,
          error: failurePayload(operation, context.failures.get(legacyError)),
        };
      } finally {
        context.active = false;
        context.failures.clear();
      }
    },
  );
}

export function captureMcpRefRewriteOutcome(
  run: () => Promise<McpRefRewriteResult>,
): Promise<McpRefRewriteOutcome> {
  return captureMcpCatalogOutcome(
    'rewrite',
    (value) => McpRefRewriteResultSchema.parse(value),
    run,
  );
}

export function captureMcpServerDeleteOutcome(
  run: () => Promise<McpServerDeleteResult>,
): Promise<McpServerDeleteOutcome> {
  return captureMcpCatalogOutcome(
    'delete',
    (value) => McpServerDeleteResultSchema.parse(value),
    run,
  );
}

export function unwrapMcpRefRewriteOutcome(
  outcome: McpRefRewriteOutcome,
): McpRefRewriteResult {
  if (outcome.ok) return outcome.value;
  if ('legacyValue' in outcome) return outcome.legacyValue;
  throw markIpcOperationPayload(outcome.legacyError, outcome.error);
}
