/**
 * Build-time ports (CAN-7961): what `next.config.ts` takes from the hosted
 * build entry (`src/hosted/registry.build.ts`) or its public twin. Types only;
 * `next.config.ts` loads before path aliases exist, so everything on this side
 * of the entry uses relative specifiers.
 */

/** A `headers()` rule, in Next's shape. */
export type BuildHeaderRule = {
  source: string;
  headers: Array<{ key: string; value: string }>;
};

export type BuildPorts = {
  /** Appended to the product's `serverExternalPackages`, in order. */
  serverExternalPackages: string[];
  /** The whole `outputFileTracingIncludes` map. */
  outputFileTracingIncludes: Record<string, string[]>;
  /** Spliced after the public image cache rules, before the font rules. */
  headerRules: BuildHeaderRule[];
};
