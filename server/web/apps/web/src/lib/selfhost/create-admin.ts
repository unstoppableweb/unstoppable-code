import { z } from 'zod';
import {
  PASSWORD_COMPROMISED_CODE,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PROFILE_NAME_MAX_LENGTH,
} from '@canopy/protocol/settings/account';
import { isBreachedPasswordCheckEnabled } from '@/lib/auth/breached-password-policy';
import { normalizeEmailAddress } from '@/lib/email-validation';
import { activeProfile, InvalidProfileError } from '@/lib/config/env';
import { PROFILE_SETTING, type SettingName } from '@/lib/config/env-schema';
import { readSetting, type EnvSource } from '@/lib/config/read-setting';

export const CREATE_ADMIN_COMMAND = 'selfhost:create-admin';

const PWNED_SETTING: SettingName = 'PWNED_PASSWORDS_API_URL';
const PEPPER_SETTING: SettingName = 'AUTH_PASSWORD_PEPPER';
const DATABASE_SETTING: SettingName = 'DATABASE_URL';
const DEFAULT_PWNED_ENDPOINT = 'https://api.pwnedpasswords.com/range/';
const MAX_STDIN_BYTES = 4096;

export class CreateAdminRefusal extends Error {
  override readonly name = 'CreateAdminRefusal';
}

export interface CreateAdminArgs {
  email: string;
  name: string;
  promoteExisting: boolean;
  passwordStdin: boolean;
}

function isControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

function refuse(message: string): never {
  throw new CreateAdminRefusal(message);
}

const USAGE = `Usage: ${CREATE_ADMIN_COMMAND} --email <address> [--name <name>] [--promote-existing] [--password-stdin]`;

export function parseCreateAdminArgs(argv: readonly string[]): CreateAdminArgs {
  let email: string | undefined;
  let name: string | undefined;
  let promoteExisting = false;
  let passwordStdin = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = flag === arg ? undefined : arg.slice(eq + 1);
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--'))
        refuse(`${flag} needs a value. ${USAGE}`);
      index += 1;
      return next;
    };
    switch (flag) {
      case '--email':
        email = takeValue();
        break;
      case '--name':
        name = takeValue();
        break;
      case '--promote-existing':
      case '--password-stdin':
        if (inline !== undefined) refuse(`${flag} takes no value. ${USAGE}`);
        if (flag === '--promote-existing') promoteExisting = true;
        else passwordStdin = true;
        break;
      case '--password':
        refuse(
          'Passwords are never taken as arguments. Use the prompt or --password-stdin.',
        );
        break;
      default:
        refuse(`Unknown argument ${JSON.stringify(arg)}. ${USAGE}`);
    }
  }
  if (email === undefined) refuse(`--email is required. ${USAGE}`);
  const trimmedName = (name ?? '').trim();
  if (trimmedName.length > PROFILE_NAME_MAX_LENGTH)
    refuse(
      `--name is longer than ${String(PROFILE_NAME_MAX_LENGTH)} characters.`,
    );
  if (Array.from(trimmedName).some(isControlCharacter))
    refuse('--name contains a control character.');
  return { email, name: trimmedName, promoteExisting, passwordStdin };
}

export function normalizeAdminEmail(raw: string): string {
  const email = normalizeEmailAddress(raw);
  if (!email || !z.email().safeParse(email).success)
    refuse(`${JSON.stringify(raw)} is not a valid email address.`);
  return email;
}

export function assertPasswordLength(password: string): void {
  if (password.length < PASSWORD_MIN_LENGTH)
    refuse(
      `The password is shorter than ${String(PASSWORD_MIN_LENGTH)} characters.`,
    );
  if (password.length > PASSWORD_MAX_LENGTH)
    refuse(
      `The password is longer than ${String(PASSWORD_MAX_LENGTH)} characters.`,
    );
}

export function assertSelfhostEnvironment(env: EnvSource): void {
  let profile: string;
  try {
    profile = activeProfile(env);
  } catch (error) {
    if (error instanceof InvalidProfileError) refuse(error.message);
    throw error;
  }
  if (profile !== 'selfhost')
    refuse(
      `This command runs only under the selfhost profile; ${PROFILE_SETTING} is ${profile}.`,
    );
  if (!readSetting(DATABASE_SETTING, env))
    refuse(
      `${DATABASE_SETTING} is not set. Run this with the same environment as the app.`,
    );
  if (!readSetting(PEPPER_SETTING, env))
    refuse(
      `${PEPPER_SETTING} is not set. Run this with the same environment as the app.`,
    );
}

export function breachedPasswordEndpoint(env: EnvSource): string {
  const raw = readSetting(PWNED_SETTING, env) ?? DEFAULT_PWNED_ENDPOINT;
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return 'an invalid URL';
  }
}

export function breachedPasswordNotice(env: EnvSource): string {
  if (!isBreachedPasswordCheckEnabled(env))
    return `The breached-password check is off. Set ${PWNED_SETTING} to a range API URL to turn it on.`;
  return `Checking the password against known breaches at ${breachedPasswordEndpoint(env)} (set by ${PWNED_SETTING}). If that service can't be reached, the check is skipped, the password is accepted and the app logs breached_password_check_unavailable.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPasswordCompromisedError(error: unknown): boolean {
  return (
    isRecord(error) &&
    isRecord(error.body) &&
    error.body.code === PASSWORD_COMPROMISED_CODE
  );
}

export interface PasswordInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
}

export interface PromptOutput {
  write(text: string): unknown;
}

export async function readPasswordFromStdin(
  input: PasswordInput,
): Promise<string> {
  if (input.isTTY === true)
    refuse(
      '--password-stdin needs piped input. Leave it off to be prompted instead.',
    );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > MAX_STDIN_BYTES)
      refuse(
        `The password is longer than ${String(PASSWORD_MAX_LENGTH)} characters.`,
      );
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.endsWith('\r\n')) return text.slice(0, -2);
  if (text.endsWith('\n')) return text.slice(0, -1);
  return text;
}

function promptHidden(
  input: PasswordInput,
  output: PromptOutput,
  prompt: string,
): Promise<string> {
  const setRawMode = input.setRawMode?.bind(input);
  if (!setRawMode)
    refuse('This terminal cannot hide input. Use --password-stdin.');
  output.write(prompt);
  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw === true;
    let value = '';
    const finish = (): void => {
      input.removeListener('data', onData);
      setRawMode(wasRaw);
      input.pause();
      output.write('\n');
    };
    const onData = (chunk: string | Buffer): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const character of text) {
        if (character === '\r' || character === '\n') {
          finish();
          resolve(value);
          return;
        }
        if (character === '\u0003' || character === '\u0004') {
          finish();
          reject(new CreateAdminRefusal('Cancelled.'));
          return;
        }
        if (character === '\u007f' || character === '\b') {
          value = Array.from(value).slice(0, -1).join('');
          continue;
        }
        if (isControlCharacter(character)) continue;
        value += character;
      }
    };
    setRawMode(true);
    input.on('data', onData);
    input.resume();
  });
}

export async function promptPasswordTwice(
  input: PasswordInput,
  output: PromptOutput,
): Promise<string> {
  const first = await promptHidden(input, output, 'Password: ');
  assertPasswordLength(first);
  const second = await promptHidden(input, output, 'Repeat password: ');
  if (first !== second) refuse('The passwords do not match.');
  return first;
}

export function assertPasswordSourceAvailable(
  args: Pick<CreateAdminArgs, 'passwordStdin'>,
  input: PasswordInput,
): void {
  if (args.passwordStdin) return;
  if (input.isTTY !== true)
    refuse(
      'No terminal to prompt for a password. Pipe it in with --password-stdin.',
    );
}

export interface AdminAccount {
  id: number;
  email: string;
}

export interface ExistingAccount extends AdminAccount {
  isAnonymous: boolean;
  isServiceAccount: boolean;
}

export interface CreateAdminStore {
  findExisting(email: string): Promise<ExistingAccount | null>;
  promote(id: number): Promise<AdminAccount>;
  create(input: {
    email: string;
    name: string;
    passwordHash: string;
  }): Promise<AdminAccount>;
}

export class AccountExistsError extends Error {
  override readonly name = 'AccountExistsError';
}

export interface CreateAdminDeps {
  argv: readonly string[];
  env: EnvSource;
  stdin: PasswordInput;
  stderr: PromptOutput;
  openStore: () => Promise<CreateAdminStore>;
  hashPassword: (password: string) => Promise<string>;
}

export interface CreateAdminResult extends AdminAccount {
  outcome: 'created' | 'promoted';
}

function existingAccountRefusal(email: string): string {
  return `An account already uses ${email}. Pass --promote-existing to make it an admin.`;
}

async function hashForAdmin(
  deps: CreateAdminDeps,
  password: string,
): Promise<string> {
  deps.stderr.write(`${breachedPasswordNotice(deps.env)}\n`);
  try {
    return await deps.hashPassword(password);
  } catch (error) {
    if (isPasswordCompromisedError(error))
      refuse(
        `${breachedPasswordEndpoint(deps.env)} lists this password in known breach data. Choose a different one.`,
      );
    throw error;
  }
}

export async function runCreateAdmin(
  deps: CreateAdminDeps,
): Promise<CreateAdminResult> {
  const args = parseCreateAdminArgs(deps.argv);
  assertSelfhostEnvironment(deps.env);
  const email = normalizeAdminEmail(args.email);
  if (!args.promoteExisting) assertPasswordSourceAvailable(args, deps.stdin);

  const store = await deps.openStore();
  const existing = await store.findExisting(email);
  if (existing) {
    if (!args.promoteExisting) refuse(existingAccountRefusal(existing.email));
    if (existing.isAnonymous)
      refuse(`${existing.email} is a guest account and can't be an admin.`);
    if (existing.isServiceAccount)
      refuse(`${existing.email} is a service account and can't be an admin.`);
    const promoted = await store.promote(existing.id);
    return { ...promoted, outcome: 'promoted' };
  }

  assertPasswordSourceAvailable(args, deps.stdin);
  const password = args.passwordStdin
    ? await readPasswordFromStdin(deps.stdin)
    : await promptPasswordTwice(deps.stdin, deps.stderr);
  assertPasswordLength(password);
  const passwordHash = await hashForAdmin(deps, password);
  try {
    const created = await store.create({
      email,
      name: args.name,
      passwordHash,
    });
    return { ...created, outcome: 'created' };
  } catch (error) {
    if (error instanceof AccountExistsError)
      refuse(existingAccountRefusal(email));
    throw new Error(describeUnexpectedError(error, [passwordHash, password]));
  }
}

export function describeUnexpectedError(
  error: unknown,
  secrets: readonly string[] = [],
): string {
  const code =
    isRecord(error) && typeof error.code === 'string' ? ` (${error.code})` : '';
  const raw = error instanceof Error ? error.message : String(error);
  let line = raw.split('\n').findLast((part) => part.trim() !== '') ?? '';
  for (const secret of secrets) {
    if (secret) line = line.split(secret).join('[redacted]');
  }
  const name = error instanceof Error ? error.name : 'Error';
  return `${name}${code}: ${line.trim()}`;
}
