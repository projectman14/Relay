import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// `globals: false` in vite.config.ts means Testing Library's automatic
// afterEach(cleanup) (which relies on a global `afterEach`) never runs —
// wire it up explicitly so component trees don't leak between tests.
afterEach(() => {
  cleanup();
});
