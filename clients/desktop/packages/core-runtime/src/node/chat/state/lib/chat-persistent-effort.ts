export function hasChatPersistentEffort(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const thinkingLevel =
    'thinkingLevel' in value ? value.thinkingLevel : undefined;
  const modelConfig =
    'modelConfig' in value &&
    typeof value.modelConfig === 'object' &&
    value.modelConfig !== null
      ? value.modelConfig
      : undefined;
  const configThinkingLevel =
    modelConfig && 'thinkingLevel' in modelConfig
      ? modelConfig.thinkingLevel
      : undefined;
  const level = modelConfig
    ? (configThinkingLevel ?? thinkingLevel)
    : thinkingLevel;
  return level === 'persistent';
}
