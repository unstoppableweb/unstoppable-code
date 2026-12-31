function isTransform(schema: unknown): boolean {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    'def' in schema &&
    typeof schema.def === 'object' &&
    schema.def !== null &&
    'type' in schema.def &&
    schema.def.type === 'transform'
  );
}

export function paramsDeclareMeta(params: unknown): boolean {
  if (typeof params !== 'object' || params === null) return false;
  if ('shape' in params)
    return (
      typeof params.shape === 'object' &&
      params.shape !== null &&
      '_meta' in params.shape
    );
  if ('options' in params && Array.isArray(params.options))
    return (
      params.options.length > 0 &&
      params.options.every((option) => paramsDeclareMeta(option))
    );
  if ('in' in params && 'out' in params)
    return paramsDeclareMeta(isTransform(params.in) ? params.out : params.in);
  return false;
}
