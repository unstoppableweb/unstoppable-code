import type { RenderedEmail } from './contracts/email-renderer';

/** Marks every email sent from an environment other than production. */
export const NON_PRODUCTION_SUBJECT_PREFIX = '[Staging]';

/**
 * Fails safe: only an explicit `production` deployment sends unprefixed
 * subjects, so an unset or unexpected environment is still marked.
 */
export function subjectPrefixForEnvironment(
  deploymentEnvironment: string,
): string | null {
  return deploymentEnvironment === 'production'
    ? null
    : NON_PRODUCTION_SUBJECT_PREFIX;
}

/** Prefixes the subject only; the preheader and bodies stay unchanged. */
export function applySubjectPrefix(
  rendered: RenderedEmail,
  subjectPrefix: string | null,
): RenderedEmail {
  return subjectPrefix === null
    ? rendered
    : { ...rendered, subject: `${subjectPrefix} ${rendered.subject}` };
}
