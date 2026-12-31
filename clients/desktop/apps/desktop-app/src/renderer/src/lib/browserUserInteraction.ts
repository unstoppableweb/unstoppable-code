let generation = 0;

export function noteBrowserUserInteraction(): void {
  generation += 1;
}

export function getBrowserUserInteractionGeneration(): number {
  return generation;
}
