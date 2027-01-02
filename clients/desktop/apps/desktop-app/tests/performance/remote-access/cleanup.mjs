const tasks = new Set();
const removals = new Set();

export function onCleanup(close) {
  const task = { close };
  tasks.add(task);
  return () => tasks.delete(task);
}

export function onCleanupSync(remove) {
  const task = { remove };
  removals.add(task);
  return () => removals.delete(task);
}

export function runCleanupSync() {
  const pending = [...removals].reverse();
  removals.clear();
  for (const task of pending) {
    try {
      task.remove();
    } catch {}
  }
}

export async function runCleanup() {
  const pending = [...tasks].reverse();
  tasks.clear();
  for (const task of pending) {
    try {
      await task.close();
    } catch {}
  }
  runCleanupSync();
}
