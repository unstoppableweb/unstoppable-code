export function maskEmail(email: string): string {
  const atIndex = email.indexOf('@');
  if (atIndex < 0) {
    return '***';
  }
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex);
  const firstChar = local.slice(0, 1);
  return `${firstChar}***${domain}`;
}
