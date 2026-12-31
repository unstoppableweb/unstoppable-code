export function projectKind(
  type: unknown,
): 'repository' | 'no_repository' | null {
  if (type === 'single-repo' || type === 'multi-repo') return 'repository';
  return type === 'cowork' ? 'no_repository' : null;
}
