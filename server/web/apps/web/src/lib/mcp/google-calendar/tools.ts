/**
 * Google Calendar tool layer for the stateless MCP endpoint.
 *
 * STATELESS BY CONTRACT: every function here takes the caller's Google access
 * token as an argument and forwards it to Google. Nothing is cached, persisted,
 * or logged. Token custody stays on the user's machine, where Canopy's desktop
 * OAuth flow already keeps it — see the route handler for the reasoning. Do not
 * add a token cache, a session store, or request logging that captures the
 * Authorization header.
 */

const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';

/** Upper bound on a single Google Calendar API call. */
const GOOGLE_API_TIMEOUT_MS = 30_000;

/**
 * OAuth scopes this connector needs, narrowest-first.
 *
 * `calendar.events` covers reading and writing events;
 * `calendar.calendarlist.readonly` only enumerates calendars so the agent can
 * pick one. Both are *sensitive* (Google brand review), not *restricted* (CASA
 * security assessment) — broadening to `auth/calendar` would change that
 * calculus, so keep this list in lockstep with the OAuth consent screen and the
 * catalog entry's `oauthHints.scopes`.
 */
export const GOOGLE_CALENDAR_MCP_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
];

/**
 * MCP behaviour hints. Clients use these to gate destructive calls behind
 * confirmation, so `delete_event` must carry `destructiveHint`.
 */
export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

/** One MCP tool advertised by `tools/list`. */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

/** MCP `tools/call` result payload. */
export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/**
 * Tools are scoped to exactly what the connector's OAuth scopes grant:
 * `calendar.events` (read/write events) and `calendar.calendarlist.readonly`
 * (enumerate calendars). Adding a tool that needs a broader scope means
 * re-running Google verification, so keep this list and the requested scopes in
 * lockstep.
 */
export const GOOGLE_CALENDAR_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'list_calendars',
    description:
      "List the calendars on the user's calendar list, including each calendar's id, summary, time zone, and whether it is the primary calendar.",
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_events',
    description:
      'List events from a calendar within an optional time range. Returns event ids, summaries, start/end times, and attendees.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          description: "Calendar id. Defaults to 'primary'.",
        },
        timeMin: {
          type: 'string',
          description: 'RFC3339 lower bound (inclusive) for event end time.',
        },
        timeMax: {
          type: 'string',
          description: 'RFC3339 upper bound (exclusive) for event start time.',
        },
        q: { type: 'string', description: 'Free-text search over events.' },
        maxResults: {
          type: 'number',
          description: 'Maximum events to return (1-250). Defaults to 50.',
        },
        pageToken: {
          type: 'string',
          description:
            "Page token from a previous response's nextPageToken, to fetch the next page.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_event',
    description:
      'Create an event on a calendar. Times are RFC3339 timestamps; supply timeZone when the timestamps are not UTC.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          description: "Calendar id. Defaults to 'primary'.",
        },
        summary: { type: 'string', description: 'Event title.' },
        description: { type: 'string', description: 'Event description.' },
        location: { type: 'string', description: 'Event location.' },
        start: {
          type: 'string',
          description:
            'RFC3339 start timestamp, e.g. 2026-08-26T15:00:00-07:00.',
        },
        end: { type: 'string', description: 'RFC3339 end timestamp.' },
        timeZone: {
          type: 'string',
          description: "IANA time zone, e.g. 'America/Los_Angeles'.",
        },
        attendees: {
          type: 'array',
          items: { type: 'string' },
          description: 'Attendee email addresses.',
        },
      },
      required: ['summary', 'start', 'end'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'update_event',
    description:
      'Update fields on an existing event. Only the supplied fields are changed.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          description: "Calendar id. Defaults to 'primary'.",
        },
        eventId: { type: 'string', description: 'Id of the event to update.' },
        summary: { type: 'string' },
        description: { type: 'string' },
        location: { type: 'string' },
        start: { type: 'string', description: 'RFC3339 start timestamp.' },
        end: { type: 'string', description: 'RFC3339 end timestamp.' },
        timeZone: { type: 'string' },
        attendees: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replacement attendee email list.',
        },
      },
      required: ['eventId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'delete_event',
    description: 'Delete an event from a calendar.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: {
          type: 'string',
          description: "Calendar id. Defaults to 'primary'.",
        },
        eventId: { type: 'string', description: 'Id of the event to delete.' },
      },
      required: ['eventId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function readNumber(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter(
    (entry): entry is string => typeof entry === 'string',
  );
  return entries.length > 0 ? entries : undefined;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = readString(args, key);
  if (!value) {
    throw new ToolInputError(`Missing required argument "${key}".`);
  }
  return value;
}

function assertPathSegment(value: string, key: string): string {
  // encodeURIComponent leaves `.` intact, so `..` would survive into the path
  // and WHATWG URL would normalize the request onto a different endpoint.
  if (value === '.' || value === '..') {
    throw new ToolInputError(`"${key}" is not a valid identifier.`);
  }
  return value;
}

function calendarIdOf(args: Record<string, unknown>): string {
  return assertPathSegment(
    readString(args, 'calendarId') ?? 'primary',
    'calendarId',
  );
}

function hasAttendees(args: Record<string, unknown>): boolean {
  return readStringArray(args, 'attendees') !== undefined;
}

/** A caller-supplied argument was missing or malformed. */
export class ToolInputError extends Error {}

/**
 * Google rejected the request.
 *
 * `reason` is Google's machine-readable error reason when present. It matters
 * because a 403 spans genuine authorization failures (`insufficientPermissions`)
 * and entirely unrelated ones (`rateLimitExceeded`, `forbiddenForNonOrganizer`),
 * which must not be treated the same way.
 */
export class GoogleApiError extends Error {
  readonly status: number;
  readonly reason?: string;

  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/** Google 403 reasons that genuinely mean "this token cannot do this". */
const GOOGLE_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'insufficientPermissions',
  'accessNotConfigured',
  'authError',
  'forbidden',
]);

/** Whether an upstream rejection should force re-authentication. */
export function isGoogleAuthFailure(error: GoogleApiError): boolean {
  if (error.status === 401) return true;
  if (error.status !== 403) return false;
  // An unlabelled 403 is ambiguous; treat it as an auth failure only when
  // Google says so, otherwise a quota trip would prompt a pointless re-login.
  return (
    error.reason !== undefined && GOOGLE_AUTH_FAILURE_REASONS.has(error.reason)
  );
}

interface GoogleRequestOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  accessToken: string;
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
}

/**
 * Issue one Google Calendar API request with the caller's token.
 *
 * The token is passed straight through and never retained. Errors surface
 * Google's own `error.message` so a scope or enablement problem is legible
 * rather than an opaque status code.
 */
async function googleRequest(options: GoogleRequestOptions): Promise<unknown> {
  const url = new URL(`${CALENDAR_API_BASE}${options.path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    method: options.method,
    headers: {
      Authorization: `Bearer ${options.accessToken}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    // Without a deadline a hung upstream pins a request worker indefinitely.
    // The desktop half of this feature bounds its OAuth calls the same way.
    signal: AbortSignal.timeout(GOOGLE_API_TIMEOUT_MS),
  });

  if (response.status === 204) return {};

  const payload: unknown = await response.json().catch(() => null);

  if (!response.ok) {
    throw new GoogleApiError(
      response.status,
      readGoogleErrorMessage(payload) ??
        `Google Calendar API returned HTTP ${String(response.status)}.`,
      readGoogleErrorReason(payload),
    );
  }

  return payload;
}

function readGoogleErrorMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const error = payload.error;
  if (typeof error === 'string') return error;
  if (isRecord(error) && typeof error.message === 'string') {
    return error.message;
  }
  return undefined;
}

/** Google's `error.errors[0].reason`, or the newer `error.status`. */
function readGoogleErrorReason(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const error = payload.error;
  if (!isRecord(error)) return undefined;
  const errors = error.errors;
  if (Array.isArray(errors) && isRecord(errors[0])) {
    const reason = errors[0].reason;
    if (typeof reason === 'string') return reason;
  }
  return typeof error.status === 'string' ? error.status : undefined;
}

function textResult(value: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

function buildEventBody(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const timeZone = readString(args, 'timeZone');
  const start = readString(args, 'start');
  const end = readString(args, 'end');
  const attendees = readStringArray(args, 'attendees');

  const body: Record<string, unknown> = {};
  const summary = readString(args, 'summary');
  const description = readString(args, 'description');
  const location = readString(args, 'location');

  if (summary) body.summary = summary;
  if (description) body.description = description;
  if (location) body.location = location;
  if (start) {
    body.start = { dateTime: start, ...(timeZone ? { timeZone } : {}) };
  }
  if (end) {
    body.end = { dateTime: end, ...(timeZone ? { timeZone } : {}) };
  }
  if (attendees) {
    body.attendees = attendees.map((email) => ({ email }));
  }
  return body;
}

/**
 * Execute one MCP tool call against Google Calendar using the caller's token.
 */
export async function callGoogleCalendarTool(
  name: string,
  args: Record<string, unknown>,
  accessToken: string,
): Promise<McpToolResult> {
  switch (name) {
    case 'list_calendars': {
      const payload = await googleRequest({
        method: 'GET',
        path: '/users/me/calendarList',
        accessToken,
      });
      return textResult(payload);
    }
    case 'list_events': {
      const maxResults = readNumber(args, 'maxResults');
      const payload = await googleRequest({
        method: 'GET',
        path: `/calendars/${encodeURIComponent(calendarIdOf(args))}/events`,
        accessToken,
        query: {
          timeMin: readString(args, 'timeMin'),
          timeMax: readString(args, 'timeMax'),
          q: readString(args, 'q'),
          maxResults: String(
            Math.trunc(Math.min(Math.max(maxResults ?? 50, 1), 250)),
          ),
          pageToken: readString(args, 'pageToken'),
          singleEvents: 'true',
          orderBy: 'startTime',
        },
      });
      return textResult(payload);
    }
    case 'create_event': {
      // Validate before building so an invalid call fails on the same path
      // `update_event`/`delete_event` use.
      requireString(args, 'summary');
      requireString(args, 'start');
      requireString(args, 'end');
      const body = buildEventBody(args);
      const payload = await googleRequest({
        method: 'POST',
        path: `/calendars/${encodeURIComponent(calendarIdOf(args))}/events`,
        accessToken,
        // Google's default is to notify nobody, so an agent that reports
        // "invited Alice" would otherwise be telling the truth about the API
        // call and a lie about Alice's inbox.
        query: hasAttendees(args) ? { sendUpdates: 'all' } : undefined,
        body,
      });
      return textResult(payload);
    }
    case 'update_event': {
      const eventId = assertPathSegment(
        requireString(args, 'eventId'),
        'eventId',
      );
      const payload = await googleRequest({
        method: 'PATCH',
        path: `/calendars/${encodeURIComponent(
          calendarIdOf(args),
        )}/events/${encodeURIComponent(eventId)}`,
        accessToken,
        // Unconditional: `hasAttendees` inspects the arguments, not the event,
        // so moving an existing meeting without resending attendees would
        // otherwise notify nobody. Google no-ops this when there are none.
        query: { sendUpdates: 'all' },
        body: buildEventBody(args),
      });
      return textResult(payload);
    }
    case 'delete_event': {
      const eventId = assertPathSegment(
        requireString(args, 'eventId'),
        'eventId',
      );
      await googleRequest({
        method: 'DELETE',
        path: `/calendars/${encodeURIComponent(
          calendarIdOf(args),
        )}/events/${encodeURIComponent(eventId)}`,
        accessToken,
        // Without this a cancellation notifies nobody: the agent reports the
        // meeting cancelled while every attendee still holds a live invite.
        query: { sendUpdates: 'all' },
      });
      return textResult({ deleted: true, eventId });
    }
    default:
      throw new ToolInputError(`Unknown tool "${name}".`);
  }
}
