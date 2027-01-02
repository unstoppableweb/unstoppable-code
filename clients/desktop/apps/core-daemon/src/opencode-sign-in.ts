import {
  askableOpenCodeVariables,
  mayPassShellVariable,
  namesInOpenCodeSettings,
  PROVIDER_OF_WIDE_TOKEN,
  type AgentHostRequestBroker,
} from '@canopy/core-runtime/node/agent/host-requests';

const SIGN_IN_LIMIT_MS = 10_000;

export const OPENCODE_KEYS_UNREAD_MESSAGE =
  "This message wasn't sent, because the app didn't pass on your shell's OpenCode keys, and this model isn't available without them. Open or update the app, then send it again.";

export const OPENCODE_KEYS_WITHHELD_MESSAGE =
  "This message wasn't sent, because its OpenCode model isn't available without your shell's keys, which only messages sent in the app can use. Choose another model, or send it in the app.";

export const OPENCODE_PROXY_SIGN_IN_WITHHELD_MESSAGE =
  "This message wasn't sent, because OpenCode couldn't read its models. The proxy address on this computer has a sign-in, which only messages sent in the app can use. Send it in the app.";

export function takesKeyFromShell(
  settings: Readonly<Record<string, unknown>>,
  rawModelId: string,
): boolean {
  const id = rawModelId.split('/', 1)[0] ?? '';
  return [settings.provider, settings.providers].some((providers) => {
    const provider: unknown = Reflect.get(Object(providers), id);
    const options: unknown = Reflect.get(Object(provider), 'options');
    return [...namesInOpenCodeSettings({ options })].some((name) =>
      mayPassShellVariable(name, ['XDG_'], []),
    );
  });
}

export function openCodeSignInNames(
  settings: Readonly<Record<string, unknown>>,
  rawModelId?: string,
): string[] {
  const personal = namesInOpenCodeSettings(settings);
  const providers = new Set(
    [rawModelId, settings.small_model].flatMap((choice) =>
      typeof choice === 'string' && /^[^/]+\/.+/.test(choice)
        ? [choice.split('/', 1)[0]]
        : [],
    ),
  );
  return askableOpenCodeVariables(
    [
      ...Object.entries(PROVIDER_OF_WIDE_TOKEN).flatMap(([name, owner]) =>
        rawModelId === undefined || providers.has(owner) ? [name] : [],
      ),
      ...personal,
    ],
    [],
  );
}

export function openCodeSignInOfModel<T extends string | undefined>(
  signIn: Readonly<Record<string, T>>,
  rawModelId: string,
  settings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, T>> {
  const names = new Set(
    openCodeSignInNames(settings, rawModelId).map((name) => name.toUpperCase()),
  );
  return Object.fromEntries(
    Object.entries(signIn).filter(([key]) => {
      const name = key.toUpperCase();
      return (
        !Object.prototype.hasOwnProperty.call(PROVIDER_OF_WIDE_TOKEN, name) ||
        names.has(name)
      );
    }),
  );
}

export type DaemonOpenCodeSignInAsk = (
  names: readonly string[],
  signal: AbortSignal,
) => Promise<Readonly<Record<string, string>> | undefined>;

export async function raiseDaemonOpenCodeSignIn(
  broker: Pick<AgentHostRequestBroker, 'ownerSubscribed' | 'raise'>,
  names: readonly string[],
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (!broker.ownerSubscribed()) return undefined;
  const asked = askableOpenCodeVariables(names, []);
  try {
    const result = await broker.raise(
      {
        kind: 'owner.openCode.signIn',
        ...(asked.length > 0 && { names: asked }),
      },
      signal,
      { deadlineMs: SIGN_IN_LIMIT_MS },
    );
    return result.status === 'openCode.signIn' ? result.variables : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
