const SHELL_INTEGRATION_ENV_ENTRIES: readonly string[] = [
  'PS0=\\e]133;C$(__canopy_h=$(HISTTIMEFORMAT= builtin history 1);__canopy_h=${__canopy_h#"${__canopy_h%%[^[:space:]]*}"};__canopy_n=${__canopy_h%%[^[:digit:]]*};if [[ -n $__canopy_n ]]&&((__canopy_n>${__canopy_hist:-0}));then __canopy_h=${__canopy_h:${#__canopy_n}+2:256};__canopy_h=${__canopy_h//[[:space:]]/ };builtin printf \';%s\' "${__canopy_h//[^[:graph:] ]/?}";fi)\\a',
  'PROMPT_COMMAND=builtin printf \'\\033]133;D;%s\\007\' "$?";__canopy_hist=$(HISTTIMEFORMAT= builtin history 1);__canopy_hist=${__canopy_hist#"${__canopy_hist%%[^[:space:]]*}"};__canopy_hist=${__canopy_hist%%[^[:digit:]]*};builtin printf \'\\033]133;A\\007\'',
];

export const SHELL_INTEGRATION_ENV: Readonly<Record<string, string>> =
  Object.fromEntries(
    SHELL_INTEGRATION_ENV_ENTRIES.map((entry): [string, string] => {
      const separator = entry.indexOf('=');
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );

export type ShellIntegrationEvent =
  | { readonly kind: 'command-start'; readonly commandLine: string | null }
  | { readonly kind: 'command-end'; readonly exitCode: number | null }
  | { readonly kind: 'prompt-ready' };

export interface ShellIntegrationParser {
  push(chunk: Uint8Array): ShellIntegrationEvent[];
}

const ESC = 0x1b;
const BEL = 0x07;
const DEL = 0x7f;
const OSC_INTRODUCER = 0x5d;
const ST_FINAL = 0x5c;
const MAX_OSC_PAYLOAD_BYTES = 4096;
const MARK_PREFIX = [0x31, 0x33, 0x33, 0x3b];
const EXIT_STATUS = /^(?:0|[1-9][0-9]{0,2})$/;
const MAX_EXIT_STATUS = 255;
const payloadDecoder = new TextDecoder('utf-8', { fatal: false });

type ScanState = 'ground' | 'escape' | 'osc' | 'osc-escape';

export function createShellIntegrationParser(): ShellIntegrationParser {
  const payload = new Uint8Array(MAX_OSC_PAYLOAD_BYTES);
  let length = 0;
  let discarding = false;
  let state: ScanState = 'ground';

  const afterEscape = (byte: number): void => {
    if (byte === OSC_INTRODUCER) {
      state = 'osc';
      length = 0;
      discarding = false;
    } else {
      state = byte === ESC ? 'escape' : 'ground';
    }
  };
  const collect = (byte: number): void => {
    if (discarding) return;
    if (
      byte < 0x20 ||
      byte === DEL ||
      length === MAX_OSC_PAYLOAD_BYTES ||
      (length < MARK_PREFIX.length && byte !== MARK_PREFIX[length])
    ) {
      discarding = true;
      return;
    }
    payload[length] = byte;
    length += 1;
  };
  const terminate = (events: ShellIntegrationEvent[]): void => {
    state = 'ground';
    if (discarding || length < MARK_PREFIX.length) return;
    const event = markEvent(
      payloadDecoder.decode(payload.subarray(MARK_PREFIX.length, length)),
    );
    if (event) events.push(event);
  };
  const step = (byte: number, events: ShellIntegrationEvent[]): void => {
    if (state === 'osc') {
      if (byte === BEL) terminate(events);
      else if (byte === ESC) state = 'osc-escape';
      else collect(byte);
    } else if (state === 'osc-escape' && byte === ST_FINAL) {
      terminate(events);
    } else {
      afterEscape(byte);
    }
  };

  return {
    push(chunk: Uint8Array): ShellIntegrationEvent[] {
      const events: ShellIntegrationEvent[] = [];
      let index = 0;
      while (index < chunk.length) {
        if (state === 'ground') {
          index = chunk.indexOf(ESC, index);
          if (index === -1) break;
          state = 'escape';
        } else {
          step(chunk[index], events);
        }
        index += 1;
      }
      return events;
    },
  };
}

function markEvent(body: string): ShellIntegrationEvent | null {
  if (body === 'A') return { kind: 'prompt-ready' };
  if (body === 'C') return { kind: 'command-start', commandLine: null };
  if (body.startsWith('C;')) {
    const commandLine = body.slice(2).trim();
    return {
      kind: 'command-start',
      commandLine: commandLine === '' ? null : commandLine,
    };
  }
  if (body === 'D' || body.startsWith('D;')) {
    const status = body.slice(2);
    const exitCode = EXIT_STATUS.test(status) ? Number(status) : null;
    return {
      kind: 'command-end',
      exitCode:
        exitCode !== null && exitCode <= MAX_EXIT_STATUS ? exitCode : null,
    };
  }
  return null;
}

const MAX_COMMAND_NAME_LENGTH = 80;
const AMBIGUOUS_COMMAND = /['"`\\(){}<>|&;=$*?[\]]|^[#!]/;
const RESERVED_WORDS = new Set([
  'case',
  'coproc',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'select',
  'then',
  'time',
  'until',
  'while',
]);
export function commandNameFromCommandLine(
  commandLine: string | null,
): string | null {
  if (commandLine === null) return null;
  const word = commandLine
    .replace(/[\t\n\v\f\r]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .split(/\s+/, 1)[0];
  if (!word || AMBIGUOUS_COMMAND.test(word) || RESERVED_WORDS.has(word))
    return null;
  const name = Array.from(word.slice(word.lastIndexOf('/') + 1))
    .slice(0, MAX_COMMAND_NAME_LENGTH)
    .join('');
  return name === '' ? null : name;
}
