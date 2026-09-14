/**
 * Classification of one outbound delivery attempt's result. Pure — takes a
 * description of what happened and returns a classification, with no I/O.
 *
 * See docs/04-DELIVERY-ENGINE.md "Result classification":
 *   Success: 2xx.
 *   Permanent failure: most 4xx, no automatic retry.
 *   Retryable: 408, 425, 429, 5xx, network failures, timeouts.
 */

/** What actually happened when an attempt executed. */
export type DeliveryResult =
  { kind: 'http_response'; statusCode: number } | { kind: 'network_error' } | { kind: 'timeout' };

export type DeliveryOutcome =
  | { kind: 'success' }
  | { kind: 'terminal_failure'; reason: string }
  | { kind: 'retryable_failure'; reason: string };

/** HTTP status codes that are retryable despite being in the 4xx range. */
const RETRYABLE_4XX_STATUS_CODES: ReadonlySet<number> = new Set([408, 425, 429]);

function classifyStatusCode(statusCode: number): DeliveryOutcome {
  if (statusCode >= 200 && statusCode < 300) {
    return { kind: 'success' };
  }

  if (statusCode >= 500 && statusCode < 600) {
    return { kind: 'retryable_failure', reason: `5xx response (${statusCode})` };
  }

  if (RETRYABLE_4XX_STATUS_CODES.has(statusCode)) {
    return { kind: 'retryable_failure', reason: `retryable status (${statusCode})` };
  }

  // Everything else — most 4xx, 1xx, 3xx — is treated as a non-retryable
  // terminal failure. docs/04-DELIVERY-ENGINE.md only names 4xx explicitly
  // ("most 4xx → FAILED"); 1xx/3xx are not covered by the architecture, so
  // this follows the same "not explicitly retryable → terminal" pattern
  // rather than inventing separate handling for them. Relay does not
  // follow redirects (docs/06-SECURITY.md), so an un-followed 3xx is
  // correctly a terminal outcome as received.
  return { kind: 'terminal_failure', reason: `non-retryable response (${statusCode})` };
}

export function classifyDeliveryResult(result: DeliveryResult): DeliveryOutcome {
  switch (result.kind) {
    case 'http_response':
      return classifyStatusCode(result.statusCode);
    case 'network_error':
      return { kind: 'retryable_failure', reason: 'network error' };
    case 'timeout':
      return { kind: 'retryable_failure', reason: 'timeout' };
  }
}
