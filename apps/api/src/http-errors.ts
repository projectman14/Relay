/**
 * Shared error envelope — docs/05-API.md "Conventions":
 * `{"error": {"code", "message", "requestId"}}`. Never include SQL
 * errors, stack traces, credentials, or internal topology in `message`.
 */
export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

export function errorEnvelope(code: string, message: string, requestId: string): ErrorEnvelope {
  return { error: { code, message, requestId } };
}
