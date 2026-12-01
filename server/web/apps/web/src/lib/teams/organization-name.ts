import { TeamServiceError } from './team-permissions';

export function normalizeName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TeamServiceError(400, 'Name is required');
  }
  const name = value.trim();
  if (name.length > 256) throw new TeamServiceError(400, 'Name is too long');
  return name;
}
