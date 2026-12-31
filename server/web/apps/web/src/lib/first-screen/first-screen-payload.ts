export interface FirstScreenRead {
  readonly status: number;
  readonly body: unknown;
}

export interface FirstScreenSelection {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId?: string;
}

export interface FirstScreenStarterPrompts {
  readonly workspaceExternalId: string;
  readonly prompts: readonly { readonly id: string; readonly text: string }[];
}

export interface FirstScreenPayload {
  readonly accountKey: string;
  readonly authGeneration: string;
  readonly reads: Readonly<Record<string, FirstScreenRead>>;
  readonly selection?: FirstScreenSelection | null;
  readonly starterPrompts?: FirstScreenStarterPrompts;
}

export type FirstScreenSource =
  | FirstScreenPayload
  | null
  | Promise<FirstScreenPayload | null>;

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

export function firstScreenBody(read: FirstScreenRead | undefined): unknown {
  return read !== undefined && read.status >= 200 && read.status < 300
    ? read.body
    : undefined;
}
