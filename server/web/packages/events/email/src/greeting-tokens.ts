/**
 * Greeting substitution token contract.
 *
 * A `RenderedEmail` is produced once per event and is byte-identical for every
 * recipient; the only per-recipient element is the greeting. To keep the HTML
 * and plain-text bodies independently escape-safe, the greeting uses two
 * DISTINCT post-render substitution tokens — one only in `html`, one only in
 * `text`. Substitution happens after React Email has escaped the surrounding
 * markup, so a single shared raw token would bypass HTML escaping for names
 * containing markup characters.
 *
 * Contract halves:
 *  - Frontend (plan-frontend.md): emit exactly these token literals at the
 *    greeting position in `html`/`text`; never emit a name directly.
 *  - Backend (plan-backend.md): per recipient, replace the HTML token with
 *    `escapeHtml(name ?? GREETING_NAME_FALLBACK)` and the text token with the
 *    raw `name ?? GREETING_NAME_FALLBACK`, in isolated SendGrid personalizations.
 *    A transport that sends one message per recipient itself does the same
 *    substitution with {@link personalizeRenderedEmail}.
 *
 * Subjects never carry a name token, so no subject substitution is needed.
 */

/** Token that appears only in `RenderedEmail.html`; filled with an escaped name. */
export const RECIPIENT_NAME_HTML_TOKEN = '-recipient_name_html-' as const;

/** Token that appears only in `RenderedEmail.text`; filled with the raw name. */
export const RECIPIENT_NAME_TEXT_TOKEN = '-recipient_name_text-' as const;

/** The value substituted when a recipient has no name (`Hi there,`). */
export const GREETING_NAME_FALLBACK = 'there' as const;

/**
 * Escape a value for HTML text or a quoted attribute. The provider applies it
 * to the recipient name before it replaces {@link RECIPIENT_NAME_HTML_TOKEN}.
 */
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

/** The rendered fields a greeting token can appear in. */
export interface PersonalizableEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Replace every token in one pass: a substituted value is never scanned for
 * another token, so a name that contains a token literal stays as written.
 */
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

/**
 * Fill the greeting tokens for one recipient, as the SendGrid provider's
 * per-recipient `substitutions` do: the HTML token becomes the escaped name,
 * the text token the raw name, and a recipient without a name gets
 * {@link GREETING_NAME_FALLBACK}. The same map applies to every field, like
 * SendGrid's, so the subject passes through unchanged because it never carries
 * a token.
 */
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
