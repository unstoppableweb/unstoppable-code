/**
 * A Bot's work tool call, read from its name, input and JSON result: what the
 * chat draws for it. TrackWork draws one quiet line ("Tracking" or
 * "Updated"), a granted Suggest a "Suggestion" line, and ListWork or a
 * refused Suggest nothing. A failed or unreadable call stays an ordinary
 * tool row. Every value is what the call's result said; nothing is looked
 * up.
 */

export interface BotWorkTrackCall {
  readonly kind: 'track';
  readonly itemId: string;
  readonly title: string;
  readonly created: boolean;
  readonly nextCheckAt: string | null;
  readonly checkIns: {
    readonly enabled: boolean;
    readonly offerDismissed: boolean;
  };
}

export interface BotWorkSuggestCall {
  readonly kind: 'suggest';
  readonly granted: boolean;
}

export interface BotWorkListCall {
  readonly kind: 'list';
}

export type BotWorkToolCall =
  | BotWorkTrackCall
  | BotWorkSuggestCall
  | BotWorkListCall;

const DISPLAY_NAMES: Readonly<Record<string, BotWorkToolCall['kind']>> = {
  TrackWork: 'track',
  ListWork: 'list',
  Suggest: 'suggest',
};
const CODEX_SUFFIXES: Readonly<Record<string, BotWorkToolCall['kind']>> = {
  track_work: 'track',
  list_work: 'list',
  suggest: 'suggest',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Which work tool a tool name is, under the app's own tool namespace. */
function workToolKind(
  toolName: string,
  trustedNamespace: string,
): BotWorkToolCall['kind'] | null {
  const ns = escape(trustedNamespace);
  const mcp = new RegExp(`^mcp__${ns}_app_advisor__(.+)$`).exec(toolName);
  if (mcp?.[1] !== undefined) return DISPLAY_NAMES[mcp[1]] ?? null;
  const codex = new RegExp(`^${ns}_app_advisor_(.+)$`).exec(toolName);
  if (codex?.[1] !== undefined) return CODEX_SUFFIXES[codex[1]] ?? null;
  return null;
}

function parse(output: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(output);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The work call one tool row holds, or null when the row is not a work call
 * the chat draws in its own way (not one, failed, or unreadable).
 */
export function readBotWorkToolCall(
  toolName: string,
  result: { readonly output: string; readonly isError: boolean } | undefined,
  trustedNamespace: string,
): BotWorkToolCall | null {
  const kind = workToolKind(toolName, trustedNamespace);
  if (kind === null || result === undefined || result.isError) return null;
  if (kind === 'list') return { kind: 'list' };
  const body = parse(result.output);
  if (body === null) return null;
  if (kind === 'suggest')
    return typeof body.granted === 'boolean'
      ? { kind: 'suggest', granted: body.granted }
      : null;
  const checkIns = isRecord(body.checkIns) ? body.checkIns : null;
  if (
    typeof body.itemId !== 'string' ||
    typeof body.title !== 'string' ||
    typeof body.created !== 'boolean' ||
    checkIns === null ||
    typeof checkIns.enabled !== 'boolean' ||
    typeof checkIns.offerDismissed !== 'boolean'
  )
    return null;
  return {
    kind: 'track',
    itemId: body.itemId,
    title: body.title,
    created: body.created,
    nextCheckAt: typeof body.nextCheckAt === 'string' ? body.nextCheckAt : null,
    checkIns: {
      enabled: checkIns.enabled,
      offerDismissed: checkIns.offerDismissed,
    },
  };
}

/**
 * Whether a tracking line offers the check-in card: check-ins are off, the
 * offer wasn't dismissed and the item has a next check.
 */
export function botWorkCallOffersCheckIns(call: BotWorkTrackCall): boolean {
  return (
    !call.checkIns.enabled &&
    !call.checkIns.offerDismissed &&
    call.nextCheckAt !== null
  );
}
