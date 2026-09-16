/**
 * Sensitive-header redaction for operator inspection responses —
 * docs/06-SECURITY.md "Data exposure": "Inspection APIs should redact
 * configured sensitive headers and avoid exposing secrets." No
 * per-project header-redaction configuration surface exists yet (that
 * would be a management-settings feature, out of scope here), so this is
 * a fixed, conservative default set covering the standard
 * credential-bearing headers.
 */

const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
]);

const REDACTED = '[REDACTED]';

/** Returns a shallow-redacted copy — never mutates the input. Applies to
 * both inbound event headers (stored as `unknown`/jsonb) and outbound
 * attempt response headers. */
export function redactSensitiveHeaders(headers: unknown): unknown {
  if (headers == null || typeof headers !== 'object' || Array.isArray(headers)) {
    return headers;
  }

  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    result[name] = SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) ? REDACTED : value;
  }
  return result;
}
