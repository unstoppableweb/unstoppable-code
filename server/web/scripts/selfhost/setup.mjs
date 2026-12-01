#!/usr/bin/env node
// Writes .env for the Docker Compose stack from .env.example, generating the
// secrets a new install needs. Run it from this folder:
//
//   node scripts/selfhost/setup.mjs [--dev] [--dir <path>]
//
// It never changes a value that is already set, so running it again only
// fills settings a newer .env.example added. `--dev` also points email at the
// Mailpit test server from the `dev` profile. Node built-ins only.
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The bundled Postgres service: user and database are both `canopy`. */
export const DATABASE = Object.freeze({
  user: 'canopy',
  name: 'canopy',
  host: 'postgres',
  port: 5432,
});

/**
 * Settings this script generates when they are empty, in the order it
 * generates them. Every value is safe unquoted in `.env` and in a URL.
 */
export const GENERATED_SETTINGS = Object.freeze({
  POSTGRES_PASSWORD: (random) => random(24).toString('hex'),
  BETTER_AUTH_SECRET: (random) => random(32).toString('base64'),
  AUTH_PASSWORD_PEPPER: (random) => random(32).toString('base64'),
  SECRET_ENCRYPTION_KEY_V1: (random) => random(32).toString('base64'),
  // At least 32 characters; base64url of 32 bytes is 43.
  DEVICE_RELAY_TOKEN_SECRET: (random) => random(32).toString('base64url'),
});

/** `DATABASE_URL` is generated too, from `POSTGRES_PASSWORD`. */
export const GENERATED_NAMES = Object.freeze([
  ...Object.keys(GENERATED_SETTINGS),
  'DATABASE_URL',
]);

/** Email through Mailpit, the `dev` profile's test mail server. */
export const DEV_SETTINGS = Object.freeze({
  CANOPY_SMTP_HOST: 'mailpit',
  CANOPY_SMTP_PORT: '1025',
  CANOPY_SMTP_SECURE: 'none',
  CANOPY_EMAIL_FROM_ADDRESS: 'no-reply@example.com',
});

export class SetupError extends Error {
  name = 'SetupError';
}

const ACTIVE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const COMMENTED = /^# ?([A-Z][A-Z0-9_]*)=(.*)$/;

/**
 * A value without surrounding quotes, spaces or a trailing ` # comment`,
 * read the way Compose reads `.env`, so a hand-added comment never ends up
 * in a generated `DATABASE_URL`.
 */
export function unquote(value) {
  const trimmed = value.trim();
  const quoted = /^(['"])(.*?)\1(?:\s+#.*)?$/.exec(trimmed);
  return quoted ? quoted[2] : trimmed.replace(/ +#.*$/, '');
}

/**
 * Parses `.env` text: `NAME=value` settings, `# NAME=value` commented
 * settings, and every other line kept as it is. `values` holds the last
 * value of each active setting, unquoted.
 */
export function parseEnv(text) {
  const rows = text.split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  const lines = rows.map((raw) => {
    const active = ACTIVE.exec(raw);
    if (active)
      return { kind: 'setting', name: active[1], value: active[2], raw };
    const commented = COMMENTED.exec(raw);
    if (commented)
      return {
        kind: 'commented',
        name: commented[1],
        value: commented[2],
        raw,
      };
    return { kind: 'other', raw };
  });
  const values = new Map();
  for (const line of lines)
    if (line.kind === 'setting') values.set(line.name, unquote(line.value));
  return { lines, values };
}

/** The connection URL for the bundled Postgres service. */
export function databaseUrl(password) {
  const userInfo = [DATABASE.user, encodeURIComponent(password)].join(':');
  const address = [userInfo, `${DATABASE.host}:${DATABASE.port}`].join('@');
  return `postgresql://${address}/${DATABASE.name}?schema=public`;
}

const isSet = (values, name) => (values.get(name) ?? '') !== '';

/**
 * Compose expands `$` in unquoted and double-quoted values and unescapes
 * backslashes in double quotes, so the database would get a different
 * password from the one this script would put in `DATABASE_URL`.
 */
function refuseRewrittenPassword(lines) {
  const line = lines.findLast(
    (candidate) =>
      candidate.kind === 'setting' && candidate.name === 'POSTGRES_PASSWORD',
  );
  const raw = line?.value.trim() ?? '';
  if (raw.startsWith("'")) return;
  if (raw.includes('$') || (raw.startsWith('"') && raw.includes('\\')))
    throw new SetupError(
      'POSTGRES_PASSWORD contains $ or a backslash escape, which Compose rewrites. Put it in single quotes, or set DATABASE_URL yourself, then run this again.',
    );
}

/**
 * The `.env` text for `example` and the current `.env` (`existing`, or null
 * when there is none). Pure apart from `random(bytes)`, which returns a
 * Buffer. Throws SetupError when `DATABASE_URL` is set without
 * `POSTGRES_PASSWORD`, because a new password would not match the database.
 *
 * A new `.env` follows the example's layout. An existing one keeps its
 * layout and every value; settings it lacks are appended at the end.
 */
export function applySetup({
  example,
  existing = null,
  dev = false,
  random = randomBytes,
}) {
  const fromExample = parseEnv(example);
  const current = existing === null ? null : parseEnv(existing);
  const base = current ?? fromExample;
  const values = base.values;

  if (
    current &&
    isSet(values, 'DATABASE_URL') &&
    !isSet(values, 'POSTGRES_PASSWORD')
  )
    throw new SetupError(
      'DATABASE_URL is set in .env but POSTGRES_PASSWORD is not. A new database password would not match the existing database. Set POSTGRES_PASSWORD to the password in DATABASE_URL, then run this again.',
    );

  /** Name to value, for every setting this run writes. */
  const assign = new Map();
  const generated = [];
  for (const [name, generate] of Object.entries(GENERATED_SETTINGS))
    if (!isSet(values, name)) {
      assign.set(name, generate(random));
      generated.push(name);
    }
  if (!isSet(values, 'DATABASE_URL')) {
    if (!assign.has('POSTGRES_PASSWORD')) refuseRewrittenPassword(base.lines);
    assign.set(
      'DATABASE_URL',
      databaseUrl(
        assign.get('POSTGRES_PASSWORD') ?? values.get('POSTGRES_PASSWORD'),
      ),
    );
    generated.push('DATABASE_URL');
  }
  if (dev)
    for (const [name, value] of Object.entries(DEV_SETTINGS))
      // A new .env replaces the example's defaults; an existing one keeps
      // what the operator chose.
      if (!current || !isSet(values, name)) assign.set(name, value);

  const activeNames = new Set(
    base.lines
      .filter((line) => line.kind === 'setting')
      .map((line) => line.name),
  );
  const presentNames = new Set(
    base.lines.filter((line) => line.kind !== 'other').map((line) => line.name),
  );
  const written = new Set();
  const lines = base.lines.map((line) => {
    if (line.kind === 'other' || !assign.has(line.name)) return line.raw;
    if (
      line.kind === 'commented' &&
      (activeNames.has(line.name) || written.has(line.name))
    )
      return line.raw;
    written.add(line.name);
    return `${line.name}=${assign.get(line.name)}`;
  });

  const added = [];
  const append = (name, value) => {
    if (added.length === 0) {
      if (lines.length > 0 && lines.at(-1) !== '') lines.push('');
      lines.push('# Added by scripts/selfhost/setup.mjs.');
    }
    lines.push(`${name}=${value}`);
    added.push(name);
  };
  if (current)
    for (const line of fromExample.lines)
      if (line.kind === 'setting' && !presentNames.has(line.name)) {
        presentNames.add(line.name);
        written.add(line.name);
        append(line.name, assign.get(line.name) ?? line.value);
      }
  for (const [name, value] of assign)
    if (!written.has(name)) {
      written.add(name);
      append(name, value);
    }

  return { text: `${lines.join('\n')}\n`, generated, added };
}

/**
 * Reads `<dir>/.env.example` and writes `<dir>/.env` with mode 0600, also
 * when the file already exists. Returns what changed.
 */
export function runSetup({ dir = process.cwd(), dev = false, random } = {}) {
  const examplePath = join(dir, '.env.example');
  const envPath = join(dir, '.env');
  if (!existsSync(examplePath))
    throw new SetupError(
      `${examplePath} is missing. Run this from the server folder, or pass --dir.`,
    );
  const example = readFileSync(examplePath, 'utf8');
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
  const result = applySetup({ example, existing, dev, random });
  const changed = result.text !== existing;
  if (changed) {
    const temporary = `${envPath}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, result.text, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, envPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  chmodSync(envPath, 0o600);
  return { ...result, changed, envPath };
}

const USAGE = 'Usage: node scripts/selfhost/setup.mjs [--dev] [--dir <path>]';

export function parseArgs(argv) {
  const options = { dev: false, dir: process.cwd() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dev') options.dev = true;
    else if (arg === '--dir') {
      if (argv[index + 1] === undefined)
        throw new SetupError(`--dir needs a path.\n${USAGE}`);
      options.dir = resolve(argv[index + 1]);
      index += 1;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new SetupError(`Unknown argument: ${arg}\n${USAGE}`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const result = runSetup(options);
  const lines = [];
  if (result.generated.length > 0)
    lines.push(`Generated: ${result.generated.join(', ')}.`);
  const filled = result.added.filter(
    (name) => !result.generated.includes(name),
  );
  if (filled.length > 0)
    lines.push(`Added from .env.example: ${filled.join(', ')}.`);
  lines.push(
    result.changed
      ? `Wrote ${result.envPath}. Keep it safe: it holds the keys your data is encrypted with.`
      : `${result.envPath} is up to date.`,
  );
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
