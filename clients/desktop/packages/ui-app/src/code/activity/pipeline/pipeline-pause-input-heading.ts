export function pipelinePauseInputHeading(
  checkpoints: readonly { readonly kind: 'input' | 'action' }[],
): string {
  if (checkpoints.every((checkpoint) => checkpoint.kind === 'action'))
    return 'Waiting for you';
  return checkpoints.length === 1 ? 'Input required' : 'Inputs required';
}
