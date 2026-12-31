export const MODEL_FAMILY_IDENTIFIERS = [
  'claude',
  'codex',
  'fable',
  'opus',
  'sonnet',
  'haiku',
  'gpt-5.6',
  'gpt-5.5',
  'gpt-5.3-codex',
] as const;

export type ModelFamilyIdentifier = (typeof MODEL_FAMILY_IDENTIFIERS)[number];

export interface ModelFamilyMetadata {
  readonly family: ModelFamilyIdentifier;
  readonly familyLabel: string;
  readonly vendor: string;
  readonly sortOrder: number;
}
