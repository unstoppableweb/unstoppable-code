// How much of a step log one read returns, and the line that says when it was
// not all of it (CAN-9912). Browser-safe: imports nothing, so the reader and
// the desktop renderer share it.

const MIB = 1024 * 1024;

/**
 * The most of a step log one read returns; a longer log gives its end.
 *
 * Every hop has to fit the worst log of this size: 32 MiB of text outside
 * Latin-1 takes 64 MiB in V8, 32 million blank lines count as about 224 MiB
 * against the 256 MiB limit on an invoke reply, and control characters written
 * as JSON take 192 MiB of the daemon connection's 512 MiB. At 64 MiB the blank
 * lines alone would be refused.
 */
export const STEP_LOG_READ_MAX_BYTES = 32 * MIB;

/**
 * The first line of a log whose beginning was left out. It is part of the log
 * itself, so every reader of it says so: windows, paired computers, the
 * Portal and agents.
 */
export const STEP_LOG_OMITTED_LINE = `[Earlier output left out. Showing the last ${String(STEP_LOG_READ_MAX_BYTES / MIB)} MB of this log.]`;
