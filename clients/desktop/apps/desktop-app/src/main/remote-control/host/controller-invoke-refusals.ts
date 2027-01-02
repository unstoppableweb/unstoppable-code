import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';

export const CONTROLLER_EMBEDDED_SIGN_IN_REFUSAL =
  "Logging in inside the app isn't available from another device. Finish logging in on the computer you're controlling, or choose Open in default browser.";

interface ControllerRefusedCall {
  readonly fields: readonly string[];
  readonly message: string;
  readonly allows: (args: readonly unknown[]) => boolean;
}

function isExternalAccountStart(args: readonly unknown[]): boolean {
  const [request] = args;
  return (
    typeof request === 'object' &&
    request !== null &&
    !Array.isArray(request) &&
    (!('browser' in request) || request.browser === undefined)
  );
}

export const CONTROLLER_REFUSED_CALLS = {
  [MCP_SERVER_CHANNELS.START_ACCOUNT]: {
    fields: ['embeddedUrl'],
    message: CONTROLLER_EMBEDDED_SIGN_IN_REFUSAL,
    allows: isExternalAccountStart,
  },
} as const satisfies Readonly<Record<string, ControllerRefusedCall>>;

const REFUSED_CALLS: Readonly<Record<string, ControllerRefusedCall>> =
  CONTROLLER_REFUSED_CALLS;

export function controllerInvokeRefusal(
  channel: string,
  args: readonly unknown[],
): string | undefined {
  const refused = REFUSED_CALLS[channel];
  return refused && !refused.allows(args) ? refused.message : undefined;
}
