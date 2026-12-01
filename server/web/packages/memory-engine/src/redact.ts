import type { Redactor } from './ports';

function redactPhone(text: string): string {
  const phone = /\+?\d[\d\s().-]{8,}\d/g;
  return text.replace(phone, (match, offset: number, source: string) => {
    const prefix = source.slice(Math.max(0, offset - 20), offset);
    return /(?:phone|tel|mobile|call)/i.test(prefix) ? '<PHONE>' : match;
  });
}

function redactIp(text: string): string {
  return text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (match) =>
    match === '0.0.0.0' || match === '127.0.0.1' ? match : '<IP>',
  );
}

/** Redact credentials while preserving ordinary contact and network text. */
export function redactCredentials(text: string): string {
  let result = text;
  result = result.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '<PRIVATE_KEY>',
  );
  result = result.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '<JWT>',
  );
  result = result.replace(
    /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s"']+/gi,
    '<CONNECTION_STRING>',
  );
  result = result.replace(
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:[^\s:/@"']+@[^\s"']+/gi,
    '<CONNECTION_STRING>',
  );
  result = result.replace(
    /\b(?:github_pat_[A-Za-z0-9_]{20,}|(?:sk|pk|rk|csk|gh[opusr]|xox[bapr]|AIza|AKIA|ya29)[A-Za-z0-9_.-]{12,})\b/g,
    '<API_KEY>',
  );
  result = result.replace(
    /\b(Authorization|Proxy-Authorization)\s*:\s*(?:(?:Bearer|Basic|Digest)\s+[^\r\n]+|[A-Za-z0-9_./+=-]{12,}(?=[ \t]*(?:$|[\r\n])))/gi,
    '$1: <TOKEN>',
  );
  result = result.replace(
    /\b(Cookie|Set-Cookie)\s*:\s*[^\s=;,]+=[^\r\n]+/gi,
    '$1: <TOKEN>',
  );
  result = result.replace(
    /\b(X-Api-Key|X-Auth-Token|X-Amz-Security-Token)\s*:\s*[^\r\n]+/gi,
    '$1: <TOKEN>',
  );
  result = result.replace(
    /\b(access[_-]?key|secret[_-]?access[_-]?key|password)(\s*[=:]\s*)([A-Za-z0-9_./+=-]{12,})(?=$|[\s,;}\]])/gi,
    '$1$2<TOKEN>',
  );
  result = result.replace(
    /\b(bearer|token|apikey|api[_-]?key|secret)([=: ]+)([A-Za-z0-9_.-]{16,})/gi,
    '$1$2<TOKEN>',
  );
  result = result.replace(
    /(?<![A-Za-z0-9/+])(?=[A-Za-z0-9/+]*[A-Z])(?=[A-Za-z0-9/+]*[a-z])(?=[A-Za-z0-9/+]*[0-9])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/g,
    '<SECRET>',
  );
  return result;
}

export class DefaultRedactor implements Redactor {
  anonymize(text: string): string {
    let result = redactCredentials(text);
    result = result.replace(
      /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
      '<EMAIL>',
    );
    result = redactIp(result);
    result = redactPhone(result);
    return result;
  }
}
