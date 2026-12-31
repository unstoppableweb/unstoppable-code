interface TaskCreation {
  attempt: Promise<unknown>;
  readonly created: Promise<void>;
  readonly resolve: () => void;
}

const creations = new Map<string, TaskCreation>();

type Scope = { readonly projectId: string; readonly worktreeId: string };

const keyOf = (scope: Scope): string =>
  `${scope.projectId}/${scope.worktreeId}`;

export function trackTaskCreation(
  scope: Scope,
  attempt: Promise<unknown>,
): void {
  const key = keyOf(scope);
  let creation = creations.get(key);
  if (creation === undefined) {
    let resolve = (): void => undefined;
    const created = new Promise<void>((done) => {
      resolve = done;
    });
    creation = { attempt, created, resolve };
    creations.set(key, creation);
  } else creation.attempt = attempt;
  const tracked = creation;
  void attempt.then(
    () => {
      if (creations.get(key) !== tracked || tracked.attempt !== attempt) return;
      creations.delete(key);
      tracked.resolve();
    },
    () => undefined,
  );
}

export function isTaskBeingCreated(scope: Scope): boolean {
  return creations.has(keyOf(scope));
}

export function taskCreated(scope: Scope): Promise<void> {
  return creations.get(keyOf(scope))?.created ?? Promise.resolve();
}

export function taskCreationSettled(scope: Scope): Promise<void> {
  const creation = creations.get(keyOf(scope));
  return creation === undefined
    ? Promise.resolve()
    : Promise.race([creation.created, creation.attempt.then(() => undefined)]);
}

export function markTaskCreated(scope: Scope): void {
  const key = keyOf(scope);
  const creation = creations.get(key);
  if (creation === undefined) return;
  creations.delete(key);
  creation.resolve();
}

export function clearTaskCreations(): void {
  creations.clear();
}
