export const BUILTIN_APP_SKILL_TEMPLATES: readonly string[] = [
  '{{BRAND_INTERNAL_NAME}}-config',
  '{{BRAND_INTERNAL_NAME}}-pipeline-cli',
  '{{BRAND_INTERNAL_NAME}}-pipeline-writing',
];

export function builtinAppSkillNames(
  brandInternalName: string,
): ReadonlySet<string> {
  return new Set(
    BUILTIN_APP_SKILL_TEMPLATES.map((template) =>
      template.split('{{BRAND_INTERNAL_NAME}}').join(brandInternalName),
    ),
  );
}
