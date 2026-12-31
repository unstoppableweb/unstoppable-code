export function withPrivacyClass(
  className: string,
  privacyClassName: string,
): string {
  if (privacyClassName === '') return className;
  return className === ''
    ? privacyClassName
    : `${className} ${privacyClassName}`;
}
