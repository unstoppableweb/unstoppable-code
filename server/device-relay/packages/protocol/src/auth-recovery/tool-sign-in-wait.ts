const PREFIX = 'tool-sign-in';

export const TOOL_SIGN_IN_WAIT_MS = 15 * 60_000;

export type ToolSignInResume = 'automatic' | 'person' | 'background';

export interface ToolSignInWait {
  readonly resume: ToolSignInResume;
  readonly stoppedAt: number;
}

const RESUMES: Readonly<Record<string, ToolSignInResume>> = {
  a: 'automatic',
  p: 'person',
  b: 'background',
};
const LETTERS: Readonly<Record<ToolSignInResume, string>> = {
  automatic: 'a',
  person: 'p',
  background: 'b',
};

export function toolSignInStopId(attemptRef: string): string {
  return `${PREFIX}:stopping:${attemptRef}`;
}

export function toolSignInWaitId(
  { resume, stoppedAt }: ToolSignInWait,
  attemptRef: string,
): string {
  return [
    PREFIX,
    'waits',
    LETTERS[resume],
    stoppedAt.toString(36),
    attemptRef,
  ].join(':');
}

export function readToolSignInWait(
  stopRequestId: string | undefined,
): ToolSignInWait | undefined {
  const [prefix, kind, letter, at, attemptRef] =
    stopRequestId?.split(':') ?? [];
  const resume = letter === undefined ? undefined : RESUMES[letter];
  const stoppedAt = at === undefined ? Number.NaN : Number.parseInt(at, 36);
  if (
    prefix !== PREFIX ||
    kind !== 'waits' ||
    !resume ||
    !attemptRef ||
    !Number.isSafeInteger(stoppedAt)
  )
    return undefined;
  return { resume, stoppedAt };
}
