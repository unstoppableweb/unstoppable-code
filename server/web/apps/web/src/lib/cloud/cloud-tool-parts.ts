import { getToolFamilyFromName } from '@canopy/ui-shared/components';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type {
  CloudCoreToolCall,
  CloudCoreToolResult,
} from '@/lib/cloud/core-wire';
import { cloudDelegationPart } from '@/lib/cloud/cloud-delegation-parts';

/**
 * Build the turn's thinking block. `data.text` is what BOTH shared part
 * renderers read first, so this is the one shape that renders on every surface.
 */
export function reasoningPart(text: string): RemoteControlChatPart {
  return { kind: 'thinking', data: { text } };
}

/**
 * Fold one core tool call into a `tool_use` part.
 *
 * `toolFamily` is stamped with the browser-safe shared helper so completed
 * cloud turns collapse through the same shared turn-group categorization as
 * desktop turns.
 *
 * `input` is a STRING because one of the two renderers reads `data.input`
 * without a stringify fallback — the wire boundary already resolved it.
 *
 * A Delegate Task call whose result started a delegation becomes the shared
 * managed delegation card instead (CAN-6303).
 */
export function coreToolCallToPart(
  call: CloudCoreToolCall,
  result?: CloudCoreToolResult,
): RemoteControlChatPart {
  const delegation = cloudDelegationPart({
    ...(call.toolCallId ? { toolCallId: call.toolCallId } : {}),
    toolName: call.toolName,
    input: call.input,
    ...(result ? { result } : {}),
  });
  if (delegation !== undefined) return delegation;
  return {
    kind: 'tool_use',
    toolFamily: getToolFamilyFromName(call.toolName, undefined, call.input),
    data: {
      toolUseId: call.toolCallId ?? '',
      toolName: call.toolName,
      input: call.input,
      ...(result ? { result: toolResultData(result) } : {}),
    },
  };
}

export function toolResultData(result: CloudCoreToolResult): {
  toolUseId: string;
  output: string;
  isError: boolean;
} {
  return {
    toolUseId: result.toolCallId ?? '',
    output: result.output,
    isError: result.isError,
  };
}
