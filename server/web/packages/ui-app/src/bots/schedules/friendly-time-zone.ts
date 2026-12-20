/** Zone ids whose city has a newer English name. */
const RENAMED_CITIES: Readonly<Record<string, string>> = {
  Kiev: 'Kyiv',
  Calcutta: 'Kolkata',
  Saigon: 'Ho Chi Minh City',
  Rangoon: 'Yangon',
};

/**
 * A time zone as a person reads it (CAN-10616 P6): "Kyiv time (UTC+2)" for
 * `Europe/Kiev`. The id itself for zones without a city (`UTC`, `Etc/*`)
 * and for zones this browser can't name.
 */
export function friendlyTimeZone(zone: string, now = new Date()): string {
  const parts = zone.split('/');
  const city = parts.length > 1 ? (parts[parts.length - 1] ?? '') : '';
  if (city === '' || parts[0] === 'Etc') return zone;
  let offset: string;
  try {
    offset =
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        timeZoneName: 'shortOffset',
      })
        .formatToParts(now)
        .find((part) => part.type === 'timeZoneName')
        ?.value.replace(/^GMT/, 'UTC') ?? '';
  } catch {
    return zone;
  }
  if (offset === 'UTC') offset = 'UTC+0';
  const name = RENAMED_CITIES[city] ?? city.replace(/_/g, ' ');
  return offset === '' ? `${name} time` : `${name} time (${offset})`;
}
