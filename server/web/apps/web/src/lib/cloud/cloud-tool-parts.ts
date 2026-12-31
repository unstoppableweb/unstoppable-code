import { getToolFamilyFromName } from '@canopy/ui-shared/components';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type {
  CloudCoreToolCall,
  CloudCoreToolResult,
} from '@/lib/cloud/core-wire';
import { cloudDelegationPart } from '@/lib/cloud/cloud-delegation-parts';

export function reasoningPart(text: string): RemoteControlChatPart {
  return { kind: 'thinking', data: { text } };
}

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
