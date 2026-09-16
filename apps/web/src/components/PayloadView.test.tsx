import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { PayloadView } from './PayloadView';

function bufferFrom(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

describe('PayloadView', () => {
  it('renders JSON formatted by default with a raw toggle', async () => {
    render(<PayloadView body={bufferFrom('{"a":1,"b":2}')} contentType="application/json" />);
    expect(screen.getByText(/"a": 1/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Raw' }));
    expect(screen.getByText('{"a":1,"b":2}')).toBeInTheDocument();
  });

  it('renders non-JSON content as plain text', () => {
    render(<PayloadView body={bufferFrom('plain text body')} contentType="text/plain" />);
    expect(screen.getByText('plain text body')).toBeInTheDocument();
  });

  it('never renders payload content as live HTML — no toggle for malformed JSON', () => {
    render(<PayloadView body={bufferFrom('<script>alert(1)</script>')} contentType="text/html" />);
    // Content-Type is untrusted and displayed as text metadata only.
    expect(screen.getByText('Content-Type: text/html')).toBeInTheDocument();
    expect(screen.getByText('<script>alert(1)</script>')).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
  });

  it('flags binary content instead of attempting to render it as text', () => {
    const binary = new Uint8Array([0, 1, 2, 3, 255, 254]).buffer;
    render(<PayloadView body={binary} contentType="application/octet-stream" />);
    expect(screen.getByText(/binary content/i)).toBeInTheDocument();
  });

  it('shows the original content type exactly as provided', () => {
    render(<PayloadView body={bufferFrom('hi')} contentType="application/vnd.custom+json" />);
    expect(screen.getByText('Content-Type: application/vnd.custom+json')).toBeInTheDocument();
  });
});
