import { sameJsonValue } from '@canopy/app-state';

interface RunWithOutput {
  readonly outputLines: readonly string[];
}

function sameRunApartFromOutput(
  left: RunWithOutput,
  right: RunWithOutput,
): boolean {
  if (left === right) return true;
  const { outputLines: _leftLines, ...leftRun } = left;
  const { outputLines: _rightLines, ...rightRun } = right;
  void _leftLines;
  void _rightLines;
  return sameJsonValue(leftRun, rightRun);
}

export function sameRunListApartFromOutput(
  left: readonly RunWithOutput[],
  right: readonly RunWithOutput[],
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((run, index) => sameRunApartFromOutput(run, right[index])))
  );
}

export function sameRunsApartFromOutput(
  left: Readonly<Record<string, RunWithOutput>> | undefined,
  right: Readonly<Record<string, RunWithOutput>> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        sameRunApartFromOutput(left[key], right[key]),
    )
  );
}
