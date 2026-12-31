export type BuildHeaderRule = {
  source: string;
  headers: Array<{ key: string; value: string }>;
};

export type BuildPorts = {
  serverExternalPackages: string[];
  outputFileTracingIncludes: Record<string, string[]>;
  headerRules: BuildHeaderRule[];
};
