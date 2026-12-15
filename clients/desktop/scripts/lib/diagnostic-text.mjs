function isUnsafeUnicodeDiagnosticCode(code) {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function sanitizeDiagnosticText(value) {
  let sanitized = '';
  for (const char of String(value)) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      sanitized += `\\x${code.toString(16).padStart(2, '0')}`;
    } else if (isUnsafeUnicodeDiagnosticCode(code)) {
      sanitized += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      sanitized += char;
    }
  }
  return sanitized;
}

export function formatPinnedDiagnostic(value, sanitize) {
  return sanitize ? sanitizeDiagnosticText(value) : String(value);
}
