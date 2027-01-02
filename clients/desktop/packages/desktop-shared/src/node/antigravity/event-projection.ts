import { CursorEventProjection } from '../cursor/events';
import {
  antigravityToolDisplay,
  type AntigravityToolRoutes,
} from './tool-display';

const EMPTY_ROUTES: AntigravityToolRoutes = {
  canonicalNameFor: (): undefined => undefined,
};

export const ANTIGRAVITY_DENIED_STOP_MESSAGE =
  'Google stopped after a denied tool call. Send a follow-up to continue.';

export function createAntigravityEventProjection(input: {
  limitMessage: string;
  routes?: AntigravityToolRoutes;
  secretValues?: readonly string[];
  deniedToolResult?: (toolCallId: string) => string | undefined;
}): CursorEventProjection {
  const routes = input.routes ?? EMPTY_ROUTES;
  return new CursorEventProjection(input.limitMessage, {
    recognizeCursorErrors: false,
    toolDisplay: (tool): { name: string; input: unknown } =>
      antigravityToolDisplay(tool, routes),
    ...(input.secretValues ? { secretValues: input.secretValues } : {}),
    ...(input.deniedToolResult
      ? { toolResultOverride: input.deniedToolResult }
      : {}),
  });
}
