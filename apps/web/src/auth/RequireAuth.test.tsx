import { screen } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { clearApiKey, setApiKey } from './apiKeyStore';
import { RequireAuth } from './RequireAuth';
import { renderWithProviders } from '../test/renderWithProviders';

function ProtectedPage() {
  return <div>secret dashboard content</div>;
}
function LoginStub() {
  return <div>login screen</div>;
}

describe('RequireAuth', () => {
  afterEach(() => {
    clearApiKey();
  });

  it('redirects to /login when there is no stored API key', () => {
    renderWithProviders(
      <Routes>
        <Route path="/login" element={<LoginStub />} />
        <Route
          path="/"
          element={
            <RequireAuth>
              <ProtectedPage />
            </RequireAuth>
          }
        />
      </Routes>,
      { route: '/' },
    );
    expect(screen.getByText('login screen')).toBeInTheDocument();
    expect(screen.queryByText('secret dashboard content')).not.toBeInTheDocument();
  });

  it('renders protected content when an API key is present', () => {
    setApiKey('rk_test');
    renderWithProviders(
      <Routes>
        <Route path="/login" element={<LoginStub />} />
        <Route
          path="/"
          element={
            <RequireAuth>
              <ProtectedPage />
            </RequireAuth>
          }
        />
      </Routes>,
      { route: '/' },
    );
    expect(screen.getByText('secret dashboard content')).toBeInTheDocument();
  });
});
