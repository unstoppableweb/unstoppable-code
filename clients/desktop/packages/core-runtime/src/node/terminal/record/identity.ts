export function setOwn<T>(
  dictionary: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(dictionary, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

export function producerRunKey(producer: {
  id: string;
  runId: string;
}): string {
  const component = (value: string): string =>
    value.replace(/%/g, '%25').replace(/\//g, '%2F');
  return `${component(producer.id)}/${component(producer.runId)}`;
}
