let generation = 0;

export function noteWatcherDeliveryAuthorityChange(): void {
  generation += 1;
}

export function watcherDeliveryAuthorityGeneration(): number {
  return generation;
}
