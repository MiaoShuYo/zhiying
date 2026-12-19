/**
 * Client half of the #368 confirmation gate.
 *
 * A destructive request without a valid `x-confirmation` token comes back as
 * 409 `confirmation_required` carrying a token bound to the exact parameters of
 * that request. `confirmFetch` performs the two-step automatically: send, and
 * if the server demands confirmation, resend once with the returned token.
 *
 * The human decision stays in the UI's own confirm dialogs; callers can also
 * ask for a decision on the server's current impact and target before replay.
 * so a token bound to other parameters, another project, an expired one or an
 * already-spent one can never be substituted here.
 */

type ConfirmationBody = {
  code?: unknown;
  confirmationToken?: unknown;
  impact?: { summary?: unknown; affected?: unknown };
};

/** A response asking for a bound confirmation token, with that token extracted. */
type ConfirmationRequest = { token: string };

function readConfirmationRequest(response: Response, body: ConfirmationBody | null): ConfirmationRequest | null {
  if (response.status !== 409 || body?.code !== 'confirmation_required') return null;
  if (typeof body.confirmationToken !== 'string' || !body.confirmationToken) return null;
  return { token: body.confirmationToken };
}

/** Fetch with at most one confirmation retry; never loops, never changes the payload. */
export async function confirmFetch(input: RequestInfo | URL, init: RequestInit = {}, approve?: (impact: string) => boolean): Promise<Response> {
  const first = await fetch(input, init);
  if (first.status !== 409) return first;
  const body = await first.clone().json().catch(() => null) as ConfirmationBody | null;
  const confirmation = readConfirmationRequest(first, body);
  if (!confirmation) return first;
  if (approve) {
    const summary = body?.impact?.summary;
    const targets = body?.impact?.affected;
    if (typeof summary !== 'string' || !Array.isArray(targets) || !targets.every(target => typeof target === 'string')) return first;
    if (!approve([summary, ...targets].join('\n'))) return first;
  }
  const headers = new Headers(init.headers);
  headers.set('x-confirmation', confirmation.token);
  return fetch(input, { ...init, headers });
}
