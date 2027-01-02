export function formatCredits(credits: number): string {
  if (Number.isFinite(credits) && credits > 0 && Math.round(credits) === 0) {
    return '<1 credit';
  }
  const safe = Number.isFinite(credits) ? Math.max(0, Math.round(credits)) : 0;
  return `${safe.toLocaleString()} ${safe === 1 ? 'credit' : 'credits'}`;
}
