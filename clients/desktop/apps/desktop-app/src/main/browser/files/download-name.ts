const MAX_NAME_BYTES = 200;

function truncateUtf8(value: string, budget: number): string {
  let result = '';
  let bytes = 0;
  for (const character of Array.from(value)) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > budget) break;
    result += character;
    bytes += size;
  }
  return result;
}

function trimTrailing(value: string): string {
  return value.replace(/[ .]+$/, '');
}

function isDeviceName(name: string): boolean {
  const dot = name.indexOf('.');
  const stem = trimTrailing(dot < 0 ? name : name.slice(0, dot));
  return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i.test(
    stem,
  );
}

function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf('.');
  return dot > 0
    ? { stem: name.slice(0, dot), extension: name.slice(dot) }
    : { stem: name, extension: '' };
}

function fitName(stem: string, extension: string, suffix: string): string {
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const fittedExtension = trimTrailing(
    truncateUtf8(extension, MAX_NAME_BYTES - suffixBytes - 1),
  );
  const stemBudget =
    MAX_NAME_BYTES - suffixBytes - Buffer.byteLength(fittedExtension, 'utf8');
  let fittedStem = truncateUtf8(stem, stemBudget);
  if (!fittedExtension && !suffix) fittedStem = trimTrailing(fittedStem);
  if (!fittedStem) fittedStem = truncateUtf8('download', stemBudget);
  if (isDeviceName(`${fittedStem}${suffix}${fittedExtension}`)) {
    fittedStem = truncateUtf8(`_${stem}`, stemBudget);
  }
  return `${fittedStem}${suffix}${fittedExtension}`;
}

export function sanitizeDownloadName(input: string): string {
  const path = input.split('\0').join('').replace(/\\/g, '/');
  const basename = path.slice(path.lastIndexOf('/') + 1);
  // eslint-disable-next-line no-control-regex
  let name = trimTrailing(basename.replace(/[<>:"|?*\x00-\x1f\x7f-\x9f]/g, ''));
  if (!name) name = 'download';
  if (isDeviceName(name)) name = `_${name}`;
  const { stem, extension } = splitExtension(name);
  return fitName(stem, extension, '');
}

export function uniqueDownloadName(
  input: string,
  occupied: ReadonlySet<string>,
  taken: (candidate: string) => boolean = (): boolean => false,
): string {
  const name = sanitizeDownloadName(input);
  const occupiedKeys = new Set<string>();
  occupied.forEach((entry: string): void => {
    occupiedKeys.add(entry.toLowerCase());
  });
  const free = (candidate: string): boolean =>
    !occupiedKeys.has(candidate.toLowerCase()) && !taken(candidate);
  if (free(name)) return name;

  const { stem, extension } = splitExtension(name);
  for (let index = 1; ; index += 1) {
    const candidate = fitName(stem, extension, ` (${index})`);
    if (free(candidate)) return candidate;
  }
}
