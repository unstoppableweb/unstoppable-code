export function patchSides(patch: string): { old: string; new: string } {
  const old: string[] = [];
  const next: string[] = [];
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      old.push('');
      next.push('');
      continue;
    }
    if (line.startsWith('diff --git ')) inHunk = false;
    if (!inHunk) continue;
    if (line.startsWith(' ')) {
      old.push(line.slice(1));
      next.push(line.slice(1));
    } else if (line.startsWith('-')) old.push(line.slice(1));
    else if (line.startsWith('+')) next.push(line.slice(1));
  }
  return { old: old.join('\n'), new: next.join('\n') };
}
