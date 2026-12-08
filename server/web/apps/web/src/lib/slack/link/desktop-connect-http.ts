import 'server-only';
import type { z } from 'zod';
import type { SlackDesktopConnectRefusal } from '@canopy/protocol/slack-link';
import {
  desktopSetupRefusalResponse,
  desktopSetupResponse,
  readDesktopSetupBody,
} from '@/lib/messaging-channels/desktop-setup/http';
import {
  SLACK_DESKTOP_CONNECT_REFUSAL_STATUS,
  type DesktopConnectOutcome,
} from './desktop-connect';

/** The desktop-connect routes' JSON body, or `invalid_request`. */
export function readDesktopConnectBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<DesktopConnectOutcome<T>> {
  return readDesktopSetupBody(request, schema);
}

export function desktopConnectRefusalResponse(
  refusal: SlackDesktopConnectRefusal,
): Response {
  return desktopSetupRefusalResponse(
    refusal,
    SLACK_DESKTOP_CONNECT_REFUSAL_STATUS,
  );
}

export function desktopConnectResponse<T>(
  outcome: DesktopConnectOutcome<T>,
): Response {
  return desktopSetupResponse(outcome, SLACK_DESKTOP_CONNECT_REFUSAL_STATUS);
}
