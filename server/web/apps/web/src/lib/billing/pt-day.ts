const PT_TIME_ZONE = 'America/Los_Angeles';

interface PtWallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const PT_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: PT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function partValue(parts: Intl.DateTimeFormatPart[], type: string): number {
  const found = parts.find((p) => p.type === type);
  return found ? Number(found.value) : 0;
}

function ptWallClockParts(now: Date): PtWallClockParts {
  const parts = PT_FORMATTER.formatToParts(now);
  const rawHour = partValue(parts, 'hour');
  return {
    year: partValue(parts, 'year'),
    month: partValue(parts, 'month'),
    day: partValue(parts, 'day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: partValue(parts, 'minute'),
    second: partValue(parts, 'second'),
  };
}

function ptOffsetMs(instant: Date): number {
  const p = ptWallClockParts(instant);
  const wallClockAsUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return wallClockAsUtc - (instant.getTime() - instant.getUTCMilliseconds());
}

export function startOfPtDay(now: Date): Date {
  const p = ptWallClockParts(now);
  const wallMidnightAsUtc = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  const guess = new Date(wallMidnightAsUtc - ptOffsetMs(now));
  return new Date(wallMidnightAsUtc - ptOffsetMs(guess));
}
