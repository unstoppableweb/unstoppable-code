import type { RenderedEmail } from './contracts/email-renderer';

export const NON_PRODUCTION_SUBJECT_PREFIX = '[Staging]';

export function subjectPrefixForEnvironment(
  deploymentEnvironment: string,
): string | null {
  return deploymentEnvironment === 'production'
    ? null
    : NON_PRODUCTION_SUBJECT_PREFIX;
}

export function applySubjectPrefix(
  rendered: RenderedEmail,
  subjectPrefix: string | null,
): RenderedEmail {
  return subjectPrefix === null
    ? rendered
    : { ...rendered, subject: `${subjectPrefix} ${rendered.subject}` };
}
