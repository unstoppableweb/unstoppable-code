/**
 * How a cloud secret request answer went, from the submit route's answer or
 * the web core's refusal: an HTTP-like status and, for a refusal the person
 * can act on, why. Never a value: Agentic Core's refusal names the field and
 * a reason code only.
 */
export interface SecretSubmitOutcome {
  readonly status: number;
  readonly message?: string;
}

/** The secret a refused field names (`values.NAME`), if any. */
function secretOf(field: string): string | null {
  return field.startsWith('values.') ? field.slice('values.'.length) : null;
}

/** What the form says about Agentic Core's refusal of `field` for `reason`. */
export function secretRefusalMessage(field: string, reason: string): string {
  const name = secretOf(field);
  if (name !== null) {
    switch (reason) {
      case 'required_missing':
        return `Enter ${name}.`;
      case 'empty':
        return `${name} is empty.`;
      case 'too_long':
        return `${name} is too long.`;
      case 'unknown_name':
        return `${name} wasn't requested.`;
    }
    return `${name} wasn't accepted.`;
  }
  return 'The secrets weren’t accepted.';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The outcome of the submit route's answer. */
export async function secretSubmitOutcome(
  response: Pick<Response, 'ok' | 'status' | 'json'>,
): Promise<SecretSubmitOutcome> {
  if (response.ok || response.status === 409 || response.status === 404)
    return { status: response.status };
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 403)
    return { status: 403, message: 'Sign in to provide secrets.' };
  const details = isRecord(body) ? body.details : undefined;
  if (
    response.status === 422 &&
    isRecord(details) &&
    typeof details.field === 'string' &&
    typeof details.reason === 'string'
  )
    return {
      status: 422,
      message: secretRefusalMessage(details.field, details.reason),
    };
  return { status: response.status };
}
