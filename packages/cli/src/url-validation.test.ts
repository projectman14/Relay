import { describe, expect, it } from 'vitest';

import { ForwardUrlValidationError, validateForwardUrl } from './url-validation.js';

describe('validateForwardUrl', () => {
  it('accepts a plain http localhost URL', () => {
    const url = validateForwardUrl('http://localhost:3000/webhook');
    expect(url.href).toBe('http://localhost:3000/webhook');
  });

  it('accepts an https URL', () => {
    expect(() => validateForwardUrl('https://localhost:3000/webhook')).not.toThrow();
  });

  it('allows a private-network / loopback address (intentional — README "Trust model")', () => {
    expect(() => validateForwardUrl('http://127.0.0.1:8080/hook')).not.toThrow();
    expect(() => validateForwardUrl('http://192.168.1.50:3000/hook')).not.toThrow();
    expect(() => validateForwardUrl('http://10.0.0.5:3000/hook')).not.toThrow();
  });

  it('rejects a malformed URL', () => {
    expect(() => validateForwardUrl('not a url')).toThrow(ForwardUrlValidationError);
  });

  it('rejects a non-http(s) scheme', () => {
    expect(() => validateForwardUrl('ftp://localhost/hook')).toThrow(ForwardUrlValidationError);
    expect(() => validateForwardUrl('file:///etc/passwd')).toThrow(ForwardUrlValidationError);
    expect(() => validateForwardUrl('unix:///tmp/sock')).toThrow(ForwardUrlValidationError);
  });

  it('rejects embedded credentials', () => {
    expect(() => validateForwardUrl('http://user:pass@localhost:3000/hook')).toThrow(
      ForwardUrlValidationError,
    );
  });

  it('rejects a fragment', () => {
    expect(() => validateForwardUrl('http://localhost:3000/hook#frag')).toThrow(
      ForwardUrlValidationError,
    );
  });

  it('rejects a URL with no hostname', () => {
    expect(() => validateForwardUrl('http://')).toThrow(ForwardUrlValidationError);
  });
});
