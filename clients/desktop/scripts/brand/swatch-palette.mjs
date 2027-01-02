import Color from 'colorjs.io';

export const SWATCH_POLICY = Object.freeze({
  duplicateDistance: 5,
  replacementDistance: 12,
  lightnessTolerance: 0.08,
  replacementFamilies: Object.freeze(['cyan', 'pink']),
});

export function swatchDistance(left, right) {
  return 100 * new Color(left).deltaEOK(new Color(right));
}

export function swatchLightness(value) {
  return new Color(value).to('oklch').coords[0];
}

export function findDuplicateSwatches(colors) {
  const duplicates = [];
  for (let left = 0; left < colors.length; left += 1) {
    for (let right = left + 1; right < colors.length; right += 1) {
      const distance = swatchDistance(colors[left], colors[right]);
      if (distance < SWATCH_POLICY.duplicateDistance) {
        duplicates.push({ left: left + 1, right: right + 1, distance });
      }
    }
  }
  return duplicates;
}
