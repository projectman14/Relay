/**
 * Validation for `--forward-to` (docs/05-API.md "CLI" / README "relay
 * listen"). This is a deliberately DIFFERENT policy from the server-side
 * destination SSRF policy (docs/06-SECURITY.md "SSRF"): this URL is
 * where THIS developer's own machine forwards THEIR OWN webhook traffic
 * to THEIR OWN local process. Blocking localhost/private-network
 * addresses here would break the CLI's entire reason to exist — "forward
 * to my local dev server" — so those are explicitly, intentionally
 * allowed. See README "Trust model" for the full explanation.
 *
 * What IS still validated: the URL must be well-formed and must not be
 * an obviously unsafe/ambiguous form — no embedded credentials (would
 * otherwise be silently sent to whatever this resolves to), no fragment
 * (meaningless for an HTTP request target and a sign the input wasn't a
 * clean URL), and only `http`/`https` schemes (never `file:`, `data:`,
 * `unix:`, etc.). The CLI also never follows redirects when forwarding
 * (`forwarder.ts`) — a validated URL is not a promise that whatever it
 * redirects to was validated too.
 */

export class ForwardUrlValidationError extends Error {}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export function validateForwardUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ForwardUrlValidationError(`--forward-to is not a valid URL: ${raw}`);
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new ForwardUrlValidationError(
      `--forward-to must use http or https (got "${url.protocol}"): ${raw}`,
    );
  }

  if (url.username !== '' || url.password !== '') {
    throw new ForwardUrlValidationError(
      `--forward-to must not embed credentials in the URL: ${raw}`,
    );
  }

  if (url.hash !== '') {
    throw new ForwardUrlValidationError(`--forward-to must not include a fragment: ${raw}`);
  }

  if (url.hostname === '') {
    throw new ForwardUrlValidationError(`--forward-to must include a hostname: ${raw}`);
  }

  return url;
}
