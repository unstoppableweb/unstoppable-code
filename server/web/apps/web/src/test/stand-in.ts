export function standIn<T extends object>(
  parts: Partial<Record<keyof NoInfer<T>, unknown>>,
): T;
export function standIn(parts: object): object {
  return parts;
}
