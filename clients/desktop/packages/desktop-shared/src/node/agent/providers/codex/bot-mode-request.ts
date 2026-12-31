import { randomUUID } from 'node:crypto';
import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import {
  BOT_MODE_REQUEST_TOOL,
  withBotModeCheck,
  type BotModeToolOp,
} from '../../../approvals/bot-mode-call';
import type { ApprovalOutcome, ApprovalSessionHandle } from './host-bridge';

/**
 * What one Codex approval request asks to run, for the Bot mode gate
 * (CAN-10459). Every approval handler names one, so no request reaches
 * Canopy's own check without the gate.
 */
export type CodexBotModeCall =
  /**
   * One command execution, decided like Claude's Bash by its command. Its
   * network host and permission overlay apply to this execution only (a
   * plain `accept`), so they only bind the call.
   */
  | {
      readonly kind: 'command';
      readonly command?: string;
      readonly cwd?: string;
      readonly network?: string;
      readonly permissions?: unknown;
    }
  /** One MCP tool call, with whatever arguments the request carries. */
  | { readonly kind: 'mcp'; readonly args: unknown }
  /** Input to a running command: what it types isn't in the request. */
  | { readonly kind: 'write-stdin' }
  /** File writes or a permission bundle: one op per check. */
  | { readonly kind: 'checks' };

/**
 * A grant widens the sandbox for the rest of a turn or session, past the
 * one call a claim admits, so it has no class: below Autopilot it is
 * blocked, never asked about.
 */
const CODEX_GRANT_TOOL = 'CodexGrant';
const CODEX_WRITE_STDIN_TOOL = 'CodexWriteStdin';
const CODEX_READ_GRANT_PREFIX = 'codex:filesystem-read:';

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function opForCheck(check: ApprovalCheck): BotModeToolOp {
  switch (check.kind) {
    case 'command':
      return { tool: 'Bash', input: { command: check.command } };
    case 'file-write':
      return check.isGrant === true
        ? { tool: CODEX_GRANT_TOOL, input: { write: check.path } }
        : { tool: 'Write', input: { file_path: check.path } };
    case 'mcp':
      return { tool: `mcp__${check.server}__${check.tool}`, input: {} };
    case 'network':
      return { tool: CODEX_GRANT_TOOL, input: { network: check.host } };
    case 'tool':
      // Claude reads any path in every mode; a read grant reads only.
      return check.toolName.startsWith(CODEX_READ_GRANT_PREFIX)
        ? {
            tool: 'Read',
            input: {
              file_path: check.toolName.slice(CODEX_READ_GRANT_PREFIX.length),
            },
          }
        : { tool: CODEX_GRANT_TOOL, input: { tool: check.toolName } };
    default:
      // A check Codex doesn't send today has no class: blocked.
      return { tool: CODEX_GRANT_TOOL, input: { kind: check.kind } };
  }
}

/**
 * The ONE op the gate decides a Codex request as (CAN-10459 R2): one row,
 * one grant and one claim per request, never one per effect.
 */
export function codexBotModeOp(
  call: CodexBotModeCall,
  checks: readonly ApprovalCheck[],
): BotModeToolOp {
  switch (call.kind) {
    case 'command':
      return {
        tool: 'Bash',
        input: {
          ...(call.command === undefined ? {} : { command: call.command }),
          ...(call.cwd === undefined ? {} : { cwd: call.cwd }),
          ...(call.network === undefined ? {} : { network: call.network }),
          ...(plainObject(call.permissions) &&
          Object.keys(call.permissions).length > 0
            ? { permissions: call.permissions }
            : {}),
        },
      };
    case 'mcp': {
      const mcp = checks.find((check) => check.kind === 'mcp');
      if (mcp === undefined) return { tool: CODEX_GRANT_TOOL, input: {} };
      return {
        tool: `mcp__${mcp.server}__${mcp.tool}`,
        // The row binds the call to what runs; a display string is kept whole.
        input: plainObject(call.args)
          ? call.args
          : { arguments: call.args ?? null },
      };
    }
    case 'write-stdin':
      return { tool: CODEX_WRITE_STDIN_TOOL, input: {} };
    case 'checks': {
      const ops = checks.map(opForCheck);
      if (ops.length === 1 && ops[0] !== undefined) return ops[0];
      return { tool: BOT_MODE_REQUEST_TOOL, input: { ops } };
    }
  }
}

/**
 * Runs Canopy's own check (`run`) only when the session's Bot mode gate
 * admits the request's one op, and checks it again after an allow
 * (CAN-10459 R1). The op carries an id minted for this request alone (R3):
 * both checks of the request agree, and no other request, even one of the
 * same Codex item, can reuse its claim. `run` resolving undefined (a
 * provider-resolved prompt) stays undefined.
 */
export async function checkWithBotMode(
  approval: Pick<ApprovalSessionHandle, 'botModeToolRefusal'> | undefined,
  call: CodexBotModeCall,
  checks: readonly ApprovalCheck[],
  run: () => Promise<ApprovalOutcome | undefined>,
): Promise<ApprovalOutcome | undefined> {
  const gate = approval?.botModeToolRefusal?.bind(approval);
  if (gate === undefined) return run();
  const op: BotModeToolOp = {
    ...codexBotModeOp(call, checks),
    toolUseId: `codex:${randomUUID()}`,
  };
  let answered = true;
  const outcome = await withBotModeCheck(
    { botModeToolRefusal: gate },
    [op],
    async (): Promise<ApprovalOutcome> => {
      const result = await run();
      if (result !== undefined) return result;
      answered = false;
      return { decision: 'deny' };
    },
  );
  return answered ? outcome : undefined;
}
