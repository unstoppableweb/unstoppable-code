export type CspContribution = {
  scriptSources: readonly string[];
  styleSources: readonly string[];
  fontSources: readonly string[];
  connectSources: readonly string[];
  connectSourcesTrailing: readonly string[];
  frameSources: readonly string[];
  formActionSources: readonly string[];
  reportUri?: string;
};
