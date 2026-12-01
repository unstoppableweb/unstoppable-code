/**
 * Public surface of the transactional email presentation layer.
 *
 * A composition root (the email worker, or the web app's direct transports)
 * constructs the renderer with {@link createEmailRenderer} and injects the
 * CTA host and brand name. Templates and helpers stay internal to this
 * package, and nothing here reads environment variables.
 */
export type { EmailRenderer, RenderedEmail } from './contracts/email-renderer';
export { createEmailRenderer } from './renderer';
export type {
  CreateEmailRendererConfig,
  EmailRendererConfig,
} from './renderer';
export {
  NON_PRODUCTION_SUBJECT_PREFIX,
  subjectPrefixForEnvironment,
} from './subject-prefix';
export {
  PermanentEmailError,
  type PermanentEmailErrorReason,
} from './permanent-error';
export {
  isRetiredLaunchTemplate,
  retiredTemplateName,
  type RetiredLaunchTemplate,
} from './retired-templates';
