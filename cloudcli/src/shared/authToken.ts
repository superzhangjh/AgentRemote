/**
 * The client's half of the JWT session: parsing, expiry, storage and the two
 * events the auth context listens to.
 *
 * Extracted from api.ts, which is meant to be the endpoint map plus its request
 * helpers. This is the security-sensitive part and it is what WebSocketContext,
 * AuthContext, the shell socket and the file-tree uploader actually import.
 */

export const AUTH_TOKEN_REFRESHED_EVENT = 'auth-token-refreshed';
export const AUTH_SESSION_EXPIRED_EVENT = 'auth-session-expired';

const AUTH_TOKEN_STORAGE_KEY = 'auth-token';

// The live session token for this page. localStorage is only a persistence
// layer: some Android WebViews accept writes and removals without applying
// them (read-only or full storage), so request code must never depend on
// storage reflecting the token a login just produced. Keeping it in memory
// also means another tab removing the stored copy cannot sign this page out.
let sessionToken: string | null = null;

// Only accept a refreshed token that has this app's issued JWT shape
// (three base64url segments). An attacker-injected/malformed header value
// must never overwrite the stored auth token.
export const isValidRefreshedToken = (token: unknown): token is string =>
  typeof token === 'string' &&
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);

type TokenClaims = {
  issuedAt: number;
  expiresAt: number;
};

const readTokenClaims = (token: unknown): TokenClaims | null => {
  if (!isValidRefreshedToken(token)) {
    return null;
  }

  try {
    const encodedPayload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = encodedPayload.padEnd(
      encodedPayload.length + ((4 - (encodedPayload.length % 4)) % 4),
      '=',
    );
    const payload = JSON.parse(atob(paddedPayload)) as { iat?: unknown; exp?: unknown };

    if (
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp)
    ) {
      return null;
    }

    return { issuedAt: payload.iat * 1000, expiresAt: payload.exp * 1000 };
  } catch {
    return null;
  }
};

// Tolerance for client/server clock skew. The server's own jwt.verify is the
// real authority; this check only decides whether the client should discard a
// token locally. Without an allowance, a browser clock running slightly ahead
// reads a still-server-valid token as expired and drops the session.
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

export const isAuthTokenExpired = (token: unknown): boolean => {
  const claims = readTokenClaims(token);
  return claims ? Date.now() >= claims.expiresAt + TOKEN_EXPIRY_SKEW_MS : false;
};

export const getAuthTokenRefreshDelay = (token: unknown): number | null => {
  const claims = readTokenClaims(token);
  if (!claims) {
    return null;
  }

  const refreshAt = claims.issuedAt + ((claims.expiresAt - claims.issuedAt) / 2);
  return Math.max(0, refreshAt - Date.now());
};

const readPersistedToken = (): string | null => {
  try {
    return localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
};

/**
 * Ends the session unless `expiredToken` names a token other than the one this
 * page is using. The guard keeps a late response for an old token from
 * clearing a session that a newer login has already established.
 */
export const expireAuthSession = (reason?: string, expiredToken?: string | null): void => {
  const currentToken = sessionToken ?? readPersistedToken();
  if (expiredToken && currentToken && currentToken !== expiredToken) {
    return;
  }

  sessionToken = null;
  try {
    // Remove only the token this call is about, so a token another tab saved
    // in the meantime survives.
    if (!expiredToken || readPersistedToken() === expiredToken) {
      localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // A read-only localStorage must not prevent the in-memory session ending.
  }

  if (reason) {
    console.warn('[Auth] Session ended:', reason);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(AUTH_SESSION_EXPIRED_EVENT));
  }
};

export const getStoredAuthToken = (): string | null => {
  if (sessionToken && !isAuthTokenExpired(sessionToken)) {
    return sessionToken;
  }

  const persistedToken = readPersistedToken();
  if (persistedToken && !isAuthTokenExpired(persistedToken)) {
    // Adopt a token another tab rotated while this page was idle.
    sessionToken = persistedToken;
    return persistedToken;
  }

  if (sessionToken || persistedToken) {
    expireAuthSession('token expired in getStoredAuthToken');
  }
  return null;
};

export const storeAuthToken = (token: unknown): boolean => {
  if (!isValidRefreshedToken(token)) {
    return false;
  }

  sessionToken = token;
  try {
    localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    // Some WebViews accept setItem but keep returning the previous value.
    // Warn so storage problems are diagnosable; the in-memory token still
    // keeps this page authenticated.
    if (readPersistedToken() !== token) {
      console.warn('[Auth] localStorage did not persist the auth token; keeping it in memory for this page.');
    }
  } catch (error) {
    console.warn('[Auth] Failed to set auth-token in localStorage:', error);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_TOKEN_REFRESHED_EVENT, { detail: token }));
  }
  return true;
};

/** Clears the live and persisted token on logout without announcing an expiry. */
export const clearAuthToken = (): void => {
  sessionToken = null;
  try {
    localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    // Nothing else to clear when storage is unavailable.
  }
};
