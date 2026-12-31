const OSC_SEQUENCE = new RegExp(
  String.raw`\u001b\][^\u0007]*(?:\u0007|\u001b\\)`,
  'g',
);
const CSI_SEQUENCE = new RegExp(String.raw`\u001b\[[0-?]*[ -/]*[@-~]`, 'g');
// eslint-disable-next-line no-control-regex -- the pattern is for them.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/gu;

const MAX_DETAIL_LENGTH = 400;

export function findAntigravityLoginFailure(output: string): string | null {
  const lines = output
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .split(/\r?\n|\r/u)
    .map((line) => line.replace(CONTROLS, '').trim())
    .filter((line) => line.length > 0 && !line.endsWith('*'));
  const last = lines[lines.length - 1];
  return last ? last.slice(0, MAX_DETAIL_LENGTH) : null;
}
