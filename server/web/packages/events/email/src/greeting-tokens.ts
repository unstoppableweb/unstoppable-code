export const RECIPIENT_NAME_HTML_TOKEN = '-recipient_name_html-' as const;

export const RECIPIENT_NAME_TEXT_TOKEN = '-recipient_name_text-' as const;

export const GREETING_NAME_FALLBACK = 'there' as const;

export function escapeHtml(value: string): string {
  return value
    .split('&')
    .join('&amp;')
    .split('<')
    .join('&lt;')
    .split('>')
    .join('&gt;')
    .split('"')
    .join('&quot;')
    .split("'")
    .join('&#39;');
}

export interface PersonalizableEmail {
  subject: string;
  html: string;
  text: string;
}

function replaceTokens(
  value: string,
  substitutions: ReadonlyArray<readonly [string, string]>,
): string {
  const [first, ...rest] = substitutions;
  if (first === undefined) return value;
  const [token, replacement] = first;
  return value
    .split(token)
    .map((part) => replaceTokens(part, rest))
    .join(replacement);
}

export function personalizeRenderedEmail(
  rendered: PersonalizableEmail,
  recipient: { readonly name: string | null },
): PersonalizableEmail {
  const greetingName = recipient.name ?? GREETING_NAME_FALLBACK;
  const substitutions: ReadonlyArray<readonly [string, string]> = [
    [RECIPIENT_NAME_HTML_TOKEN, escapeHtml(greetingName)],
    [RECIPIENT_NAME_TEXT_TOKEN, greetingName],
  ];
  return {
    subject: replaceTokens(rendered.subject, substitutions),
    html: replaceTokens(rendered.html, substitutions),
    text: replaceTokens(rendered.text, substitutions),
  };
}
