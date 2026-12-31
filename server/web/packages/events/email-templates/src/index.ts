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
