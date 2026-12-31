const MIB = 1024 * 1024;

export const STEP_LOG_READ_MAX_BYTES = 32 * MIB;

export const STEP_LOG_OMITTED_LINE = `[Earlier output left out. Showing the last ${String(STEP_LOG_READ_MAX_BYTES / MIB)} MB of this log.]`;
