/**
 * Bash shell integration for the web cloud terminal.
 *
 * The browser only sees the sandbox PTY's byte stream, not its foreground
 * process. The PTY start frame therefore injects `SHELL_INTEGRATION_ENV`, and
 * bash reports its own command lifecycle as OSC 133 marks in its output:
 *
 * - PS0 prints `ESC ] 133 ; C BEL` or `ESC ] 133 ; C ; <label> BEL` after a
 *   command line is read and before it runs. The label is the command's
 *   history entry, with the index stripped, whitespace folded to spaces,
 *   non-printable characters replaced with `?`, and at most 256 characters.
 *   Bash omits it when it added no fresh history entry: repeats under
 *   ignoredups, ignorespace, HISTIGNORE, or disabled history. The label
 *   therefore never repeats the previous command.
 * - PROMPT_COMMAND prints `ESC ] 133 ; D ; <$?> BEL` then `ESC ] 133 ; A BEL`
 *   before every prompt. That includes the first prompt, an empty Enter, a
 *   comment-only line and Ctrl+C at an idle prompt, where no C came first.
 *
 * `createShellIntegrationParser` is purely lexical. It turns output bytes into
 * mark events and never decides whether a command is running. The runtime
 * that feeds it owns that state. It feeds each live PTY output chunk exactly
 * once, in arrival order, and passes the original bytes through unchanged to
 * output and replay; replayed bytes are never parsed again for activity. The
 * runtime contract:
 *
 * - Activity arms only after the PTY connection's first `prompt-ready` (A).
 *   A `command-start` before that is ignored, so a shell whose rc clobbers
 *   PROMPT_COMMAND never shows a permanently busy dot.
 * - `command-end` (D) while running ends the command with its `exitCode`
 *   (`null` if unknown).
 * - D while idle only seeds readiness (no completion).
 * - `prompt-ready` (A) while running is ignored, because program output can
 *   spoof it (for example `echo $'\e]133;A\a'`).
 * - A new `command-start` while running first ends the previous command with
 *   an unknown outcome (`exitCode` `null`), then starts the new one.
 * - OSC marks are advisory and never authorize wake, spending, or lifecycle
 *   actions.
 */

// Verbatim from the REG-2987 Step 0 launch contract, as `KEY=VALUE` entries.
const SHELL_INTEGRATION_ENV_ENTRIES: readonly string[] = [
  'PS0=\\e]133;C$(__canopy_h=$(HISTTIMEFORMAT= builtin history 1);__canopy_h=${__canopy_h#"${__canopy_h%%[^[:space:]]*}"};__canopy_n=${__canopy_h%%[^[:digit:]]*};if [[ -n $__canopy_n ]]&&((__canopy_n>${__canopy_hist:-0}));then __canopy_h=${__canopy_h:${#__canopy_n}+2:256};__canopy_h=${__canopy_h//[[:space:]]/ };builtin printf \';%s\' "${__canopy_h//[^[:graph:] ]/?}";fi)\\a',
  'PROMPT_COMMAND=builtin printf \'\\033]133;D;%s\\007\' "$?";__canopy_hist=$(HISTTIMEFORMAT= builtin history 1);__canopy_hist=${__canopy_hist#"${__canopy_hist%%[^[:space:]]*}"};__canopy_hist=${__canopy_hist%%[^[:digit:]]*};builtin printf \'\\033]133;A\\007\'',
];

/**
 * `env` for the sandbox PTY start frame, merged over `SANDBOX_PTY_DEFAULT_ENV`.
 * The launch stays `/bin/bash -l` with no rcfile. Requires bash 4.4 or later
 * (PS0).
 *
 * These are the exact values verified on a real Vercel Sandbox (REG-2987
 * Step 0, summarized in
 * `docs/planning/2026-09-24-reg-2987-terminal-status-parity/step0-shell-integration-evidence.md`).
 * Any change needs a new provider run.
 */
export const SHELL_INTEGRATION_ENV: Readonly<Record<string, string>> =
  Object.fromEntries(
    // Both values contain `=`, so split each entry on the first one only.
    SHELL_INTEGRATION_ENV_ENTRIES.map((entry): [string, string] => {
      const separator = entry.indexOf('=');
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );

/**
 * One OSC 133 mark:
 * - `command-start` (C): a command line was read and is about to run.
 *   `commandLine` is the trimmed label, or `null` when there is none.
 * - `command-end` (D): the previous command finished. `exitCode` is 0–255, or
 *   `null` when the status is missing or invalid.
 * - `prompt-ready` (A): the prompt is being drawn.
 */
export type ShellIntegrationEvent =
  | { readonly kind: 'command-start'; readonly commandLine: string | null }
  | { readonly kind: 'command-end'; readonly exitCode: number | null }
  | { readonly kind: 'prompt-ready' };

export interface ShellIntegrationParser {
  /**
   * Scans one output chunk and returns the marks it completes, in stream
   * order. Scanner state carries across chunks. The chunk is neither modified
   * nor retained.
   */
  push(chunk: Uint8Array): ShellIntegrationEvent[];
}

const ESC = 0x1b;
const BEL = 0x07;
const DEL = 0x7f;
const OSC_INTRODUCER = 0x5d; // `]`
const ST_FINAL = 0x5c; // `\`, as in ESC `\` (string terminator)
/** Bytes between `ESC ]` and the terminator. Longer OSCs are discarded. */
const MAX_OSC_PAYLOAD_BYTES = 4096;
const MARK_PREFIX = [0x31, 0x33, 0x33, 0x3b]; // `133;`
const EXIT_STATUS = /^(?:0|[1-9][0-9]{0,2})$/;
const MAX_EXIT_STATUS = 255;
const payloadDecoder = new TextDecoder('utf-8', { fatal: false });

type ScanState = 'ground' | 'escape' | 'osc' | 'osc-escape';

/**
 * Streaming scanner for `ESC ] 133 ; … BEL` and `ESC ] 133 ; … ESC \`.
 * It ignores other OSCs and unknown 133 subcommands, and never buffers
 * ordinary output.
 *
 * An OSC that exceeds 4096 payload bytes, or contains a control byte, is
 * discarded through its terminator, and no part of it is read as a mark. An
 * ESC followed by anything other than `\` also ends an OSC unterminated. The
 * OSC is dropped, and the byte after the ESC is read as the start of the next
 * escape sequence, so a following mark still parses.
 */
export function createShellIntegrationParser(): ShellIntegrationParser {
  const payload = new Uint8Array(MAX_OSC_PAYLOAD_BYTES);
  let length = 0;
  // Set once the current OSC cannot be a well-formed mark.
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
      // The byte after an ESC, including one that interrupts an OSC.
      afterEscape(byte);
    }
  };

  return {
    push(chunk: Uint8Array): ShellIntegrationEvent[] {
      const events: ShellIntegrationEvent[] = [];
      let index = 0;
      while (index < chunk.length) {
        if (state === 'ground') {
          // Ordinary output: jump straight to the next ESC.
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
/** Shell syntax in the first word makes it unsuitable as a display label. */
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
/**
 * Best-effort display name: the basename of the first whitespace-delimited
 * word (`npm run dev` → `npm`, `/usr/bin/make` → `make`, `sudo …` → `sudo`).
 * Removes control/format characters and caps the name at 80 code points.
 * Missing or ambiguous first words get no name; arguments are not inspected.
 * This only labels shell output and never validates or changes terminal input.
 */
export function commandNameFromCommandLine(
  commandLine: string | null,
): string | null {
  if (commandLine === null) return null;
  const word = commandLine
    .replace(/[\t\n\v\f\r]/g, ' ')
    // Format characters too: a bidi override could reorder the copy around
    // the name, and zero-width characters could disguise it.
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
