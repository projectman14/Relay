/**
 * Destination URL validation — docs/05-API.md "Destinations",
 * docs/06-SECURITY.md "SSRF". The self-hosted MVP treats the operator
 * holding a management API credential as trusted to configure legitimate
 * destination URLs and does not require SSRF blocking (loopback/private-
 * range/cloud-metadata rejection, DNS-rebinding defense) — only URL
 * well-formedness is validated here. A hosted/multi-tenant deployment
 * must add the full SSRF policy from docs/06-SECURITY.md separately; see
 * ADR-015 for the explicit scope decision this PR makes.
 *
 * Mirrors the same validation shape as `packages/cli/src/
 * url-validation.ts`'s `--forward-to` validator (well-formed http(s)
 * only, no embedded credentials, no fragment) — reimplemented here rather
 * than imported, since `apps/api` does not depend on `packages/cli`
 * (CLAUDE.md "Architecture boundaries").
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/** Returns the parsed `URL` if well-formed, or `null` otherwise — never
 * throws, so callers can use it directly inside a Zod `.refine()`. */
export function validateDestinationUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.hash !== '') return null;
  if (url.hostname === '') return null;

  return url;
}
