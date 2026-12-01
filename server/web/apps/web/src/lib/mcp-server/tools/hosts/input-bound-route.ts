import type { z } from 'zod';
import type { ToolServiceOutcome } from '../../define-tool';
import type { HostToolSpec } from '../../host-tool';
import {
  toolError,
  toolErrorResult,
  type McpToolResult,
} from '../../tool-errors';

type HostInput = { host: string } & Record<string, unknown>;
type HostOutput = Record<string, unknown>;
type InputBoundRoute<I extends HostInput, O extends HostOutput> = Pick<
  HostToolSpec<I, O>,
  | 'managed'
  | 'connected'
  | 'managedPrepare'
  | 'connectedPrepare'
  | 'managedAuthorizeCollection'
  | 'connectedAuthorizeCollection'
  | 'managedReconcile'
  | 'connectedReconcile'
>;

function invalidOutput<O extends HostOutput>(
  outcome: ToolServiceOutcome<O>,
  schema: z.ZodType<O>,
): ToolServiceOutcome<O> {
  if (!outcome.ok) return outcome;
  const parsed = schema.safeParse(outcome.output);
  return parsed.success
    ? { ...outcome, output: parsed.data }
    : {
        ok: false,
        error: toolError(
          'internal_error',
          'The tool could not complete the call.',
        ),
      };
}

function invalidReplay<O extends HostOutput>(
  result: McpToolResult | null,
  schema: z.ZodType<O>,
): McpToolResult | null {
  if (result === null || result.isError) return result;
  const parsed = schema.safeParse(result.structuredContent);
  return parsed.success
    ? { ...result, structuredContent: parsed.data }
    : toolErrorResult(
        toolError('internal_error', 'The tool could not complete the call.'),
      );
}

/** Validates fresh host outputs and saved successful results against the request. */
export function withInputBoundHostOutput<
  I extends HostInput,
  O extends HostOutput,
>(
  routes: InputBoundRoute<I, O>,
  schemaForInput: (input: I) => z.ZodType<O>,
): InputBoundRoute<I, O> {
  const wrapped: InputBoundRoute<I, O> = { ...routes };
  if (routes.managed !== undefined) {
    const runManaged = routes.managed;
    wrapped.managed = async (input, context) =>
      invalidOutput(await runManaged(input, context), schemaForInput(input));
  }
  if (routes.connected !== undefined) {
    const runConnected = routes.connected;
    wrapped.connected = async (input, context, remote) =>
      invalidOutput(
        await runConnected(input, context, remote),
        schemaForInput(input),
      );
  }
  if (routes.managedReconcile !== undefined) {
    const reconcileManaged = routes.managedReconcile;
    wrapped.managedReconcile = async (input, context) =>
      invalidReplay(
        await reconcileManaged(input, context),
        schemaForInput(input),
      );
  }
  if (routes.connectedReconcile !== undefined) {
    const reconcileConnected = routes.connectedReconcile;
    wrapped.connectedReconcile = async (input, context, remote) =>
      invalidReplay(
        await reconcileConnected(input, context, remote),
        schemaForInput(input),
      );
  }
  return wrapped;
}
