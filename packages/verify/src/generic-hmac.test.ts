import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { verifyGenericHmacSha256 } from './generic-hmac.js';

const SECRET = Buffer.from('test-secret-value');

function sign(body: Buffer, secret: Buffer = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('verifyGenericHmacSha256', () => {
  it('accepts a valid signature', () => {
    const body = Buffer.from(JSON.stringify({ hello: 'world' }));
    const result = verifyGenericHmacSha256({
      rawBody: body,
      signatureHeaderValue: sign(body),
      secret: SECRET,
    });
    expect(result).toEqual({ valid: true });
  });

  it('rejects a signature computed with a different secret', () => {
    const body = Buffer.from('{"a":1}');
    const result = verifyGenericHmacSha256({
      rawBody: body,
      signatureHeaderValue: sign(body, Buffer.from('wrong-secret')),
      secret: SECRET,
    });
    expect(result.valid).toBe(false);
  });

  it('rejects a signature computed over different bytes', () => {
    const body = Buffer.from('{"a":1}');
    const tamperedSignature = sign(Buffer.from('{"a":2}'));
    const result = verifyGenericHmacSha256({
      rawBody: body,
      signatureHeaderValue: tamperedSignature,
      secret: SECRET,
    });
    expect(result.valid).toBe(false);
  });

  it('rejects a missing signature header', () => {
    const result = verifyGenericHmacSha256({
      rawBody: Buffer.from('body'),
      signatureHeaderValue: undefined,
      secret: SECRET,
    });
    expect(result).toEqual({ valid: false, reason: 'missing signature header' });
  });

  it('rejects an empty signature header', () => {
    const result = verifyGenericHmacSha256({
      rawBody: Buffer.from('body'),
      signatureHeaderValue: '   ',
      secret: SECRET,
    });
    expect(result.valid).toBe(false);
  });

  it('rejects a malformed signature header (wrong prefix)', () => {
    const body = Buffer.from('body');
    const result = verifyGenericHmacSha256({
      rawBody: body,
      signatureHeaderValue: `sha1=${createHmac('sha1', SECRET).update(body).digest('hex')}`,
      secret: SECRET,
    });
    expect(result).toEqual({ valid: false, reason: 'malformed signature header' });
  });

  it('rejects a malformed signature header (non-hex)', () => {
    const result = verifyGenericHmacSha256({
      rawBody: Buffer.from('body'),
      signatureHeaderValue: 'sha256=not-hex-at-all!!',
      secret: SECRET,
    });
    expect(result).toEqual({ valid: false, reason: 'malformed signature header' });
  });

  it('is case-insensitive on the sha256= prefix', () => {
    const body = Buffer.from('body');
    const expectedHex = createHmac('sha256', SECRET).update(body).digest('hex');
    const result = verifyGenericHmacSha256({
      rawBody: body,
      signatureHeaderValue: `SHA256=${expectedHex}`,
      secret: SECRET,
    });
    expect(result).toEqual({ valid: true });
  });
});
