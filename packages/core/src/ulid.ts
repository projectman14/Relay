/**
 * ULID generation — used for `events.id` (docs/03-DATA-MODEL.md: "sortable
 * ULID"). Generation is domain logic (see `@relay/db`'s schema.ts comment
 * on `events.id`), not a database or transport concern, so it lives here.
 *
 * Pure with respect to its inputs: `now` and `randomBytes` are both
 * supplied by the caller rather than read from a global clock/RNG, so this
 * is deterministic and testable like the rest of `packages/core`.
 * `randomBytes` has no default (unlike jitter's `Math.random`) — callers
 * must supply a real cryptographic random source (e.g. `node:crypto`'s
 * `randomBytes`); packages/core does not assume any particular runtime's
 * crypto API is available.
 *
 * Implements the ULID spec (https://github.com/ulid/spec): a 48-bit
 * millisecond timestamp followed by 80 bits of randomness, both encoded in
 * Crockford's Base32, for a 26-character sortable identifier.
 */

const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIMESTAMP_CHARS = 10;
const RANDOM_BYTES_LENGTH = 10;
const RANDOM_CHARS = 16;

function encodeTimestamp(ms: number): string {
  let chars = '';
  let remaining = ms;
  for (let i = 0; i < TIMESTAMP_CHARS; i++) {
    const digit = remaining % 32;
    chars = CROCKFORD_BASE32[digit] + chars;
    remaining = Math.floor(remaining / 32);
  }
  return chars;
}

function encodeRandom(bytes: Uint8Array): string {
  // 10 bytes (80 bits) -> 16 base32 characters (5 bits each), MSB first.
  let bitBuffer = 0;
  let bitCount = 0;
  let chars = '';

  for (const byte of bytes) {
    bitBuffer = (bitBuffer << 8) | byte;
    bitCount += 8;
    while (bitCount >= 5) {
      bitCount -= 5;
      const index = (bitBuffer >> bitCount) & 0x1f;
      chars += CROCKFORD_BASE32[index];
    }
  }

  return chars.padEnd(RANDOM_CHARS, '0').slice(0, RANDOM_CHARS);
}

export function generateUlid(now: Date, randomBytes: () => Uint8Array): string {
  const bytes = randomBytes();
  if (bytes.length < RANDOM_BYTES_LENGTH) {
    throw new Error(`generateUlid requires at least ${RANDOM_BYTES_LENGTH} random bytes`);
  }
  return encodeTimestamp(now.getTime()) + encodeRandom(bytes.slice(0, RANDOM_BYTES_LENGTH));
}
