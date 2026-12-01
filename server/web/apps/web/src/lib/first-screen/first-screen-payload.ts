/**
 * First-screen data: what a server render reads on the browser's behalf so a
 * surface hydrates already filled (CAN-3751). Browser-safe types only; the
 * loaders live in the `*.server.ts` modules beside this one.
 *
 * Each read is keyed by the backend-relative path the browser itself requests
 * (`/cloud/workspaces`, `/account/projects/personal`), and holds the status
 * and JSON body that route answers, produced by the route's own responder.
 */
export interface FirstScreenRead {
  readonly status: number;
  readonly body: unknown;
}

/**
 * The chat surface's selected cloud target as the selection cookie named it,
 * after the server checked the account may still open it.
 */
export interface FirstScreenSelection {
  readonly workspaceLocalId: string;
  /** The selected task (`cloud:task:<chat>`), when one is selected. */
  readonly worktreeLocalId?: string;
}

/**
 * The starter prompts the server picked from the opened project's stored set,
 * which the browser cannot pick itself without its rows changing on mount.
 */
export interface FirstScreenStarterPrompts {
  readonly workspaceExternalId: string;
  readonly prompts: readonly { readonly id: string; readonly text: string }[];
}

export interface FirstScreenPayload {
  /** The account the reads were made for; any other account ignores them. */
  readonly accountKey: string;
  readonly authGeneration: string;
  readonly reads: Readonly<Record<string, FirstScreenRead>>;
  /** Present on the app-wide payload; `null` when nothing valid is selected. */
  readonly selection?: FirstScreenSelection | null;
  /** Present on the chat payload when the opened project stores a set. */
  readonly starterPrompts?: FirstScreenStarterPrompts;
}

/**
 * A surface's first-screen data as a server render hands it over: the
 * payload when it has already arrived, else a promise of it, which the
 * surface's first requests wait for (it never suspends the surface).
 */
export type FirstScreenSource =
  | FirstScreenPayload
  | null
  | Promise<FirstScreenPayload | null>;

/** Whether `payload` was read for this browser account. */
export function firstScreenPayloadMatches(
  payload: FirstScreenPayload | null,
  account: {
    readonly accountKey?: string;
    readonly authGeneration?: string;
  },
): payload is FirstScreenPayload {
  return (
    payload !== null &&
    account.accountKey !== undefined &&
    payload.accountKey === account.accountKey &&
    payload.authGeneration === account.authGeneration
  );
}

/** A successful read's body, or `undefined`. */
export function firstScreenBody(read: FirstScreenRead | undefined): unknown {
  return read !== undefined && read.status >= 200 && read.status < 300
    ? read.body
    : undefined;
}
