import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { clearApiKey, getApiKey, setApiKey, subscribeApiKey } from './apiKeyStore';

interface AuthContextValue {
  isAuthenticated: boolean;
  login: (apiKey: string) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [isAuthenticated, setIsAuthenticated] = useState(() => getApiKey() !== null);

  useEffect(() => subscribeApiKey((key) => setIsAuthenticated(key !== null)), []);

  const value: AuthContextValue = {
    isAuthenticated,
    login: (apiKey: string) => setApiKey(apiKey),
    logout: () => clearApiKey(),
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
