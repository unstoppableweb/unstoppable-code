export interface ResumeRefusalReason {
  readonly refusalReason?: string;
}

export function resumeRefusalReason(response: object): string | undefined {
  const reason: unknown = Reflect.get(response, 'refusalReason');
  return typeof reason === 'string' && reason !== '' ? reason : undefined;
}
