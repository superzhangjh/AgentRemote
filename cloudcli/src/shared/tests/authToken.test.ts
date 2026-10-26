import assert from 'node:assert/strict';

import { beforeEach, test, vi } from 'vitest';

import {
  AUTH_SESSION_EXPIRED_EVENT,
  AUTH_TOKEN_REFRESHED_EVENT,
  clearAuthToken,
  expireAuthSession,
  getAuthTokenRefreshDelay,
  getStoredAuthToken,
  isAuthTokenExpired,
  storeAuthToken,
  TOKEN_EXPIRY_SKEW_MS,
} from '@/shared/authToken';

beforeEach(() => {
  // The live token is intentionally kept in memory, outside the Web Storage
  // mock, so tests must reset both layers.
  clearAuthToken();
  localStorage.clear();
});

// Builds a JWT-shaped string (header.payload.signature, base64url segments) without
// needing a real signing library — isAuthTokenExpired() never verifies the signature,
// it only decodes the payload, so the header/signature segments are placeholders.
const makeToken = (payload: Record<string, unknown>) => {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
};

test('isAuthTokenExpired: a token well before its exp is not expired', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = makeToken({ iat: now - 60, exp: now + 600 }); // 10 min from now
  assert.equal(isAuthTokenExpired(token), false);
});

test('isAuthTokenExpired: a token expired within the clock-skew tolerance is not treated as expired', () => {
  const now = Math.floor(Date.now() / 1000);
  const skewSeconds = TOKEN_EXPIRY_SKEW_MS / 1000;
  const token = makeToken({ iat: now - 600, exp: now - Math.floor(skewSeconds / 2) });
  assert.equal(isAuthTokenExpired(token), false);
});

test('isAuthTokenExpired: a token expired just past the clock-skew tolerance is expired', () => {
  const now = Math.floor(Date.now() / 1000);
  const skewSeconds = TOKEN_EXPIRY_SKEW_MS / 1000;
  const token = makeToken({ iat: now - 600, exp: now - skewSeconds - 5 });
  assert.equal(isAuthTokenExpired(token), true);
});

test('isAuthTokenExpired: a token expired well past the skew tolerance is expired', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = makeToken({ iat: now - 600, exp: now - 600 }); // 10 min ago
  assert.equal(isAuthTokenExpired(token), true);
});

test('isAuthTokenExpired: a malformed/unreadable token is unaffected by the skew change', () => {
  // readTokenClaims() returns null for these, so isAuthTokenExpired() short-circuits
  // to false regardless of TOKEN_EXPIRY_SKEW_MS — behaviour unchanged by this fix.
  assert.equal(isAuthTokenExpired('not-a-jwt'), false);
  assert.equal(isAuthTokenExpired('only.two-segments'), false);
  assert.equal(isAuthTokenExpired(null), false);
});

test('storeAuthToken: a valid token is persisted and announced to the app', () => {
  localStorage.clear();
  const now = Math.floor(Date.now() / 1000);
  const token = makeToken({ iat: now, exp: now + 600 });

  let announced: string | null = null;
  const onRefresh = (event: Event) => {
    announced = (event as CustomEvent<string>).detail;
  };
  window.addEventListener(AUTH_TOKEN_REFRESHED_EVENT, onRefresh);

  const stored = storeAuthToken(token);

  window.removeEventListener(AUTH_TOKEN_REFRESHED_EVENT, onRefresh);
  assert.equal(stored, true);
  assert.equal(localStorage.getItem('auth-token'), token);
  assert.equal(announced, token);
});

test('storeAuthToken: a non-token value is rejected and does not overwrite the session', () => {
  localStorage.clear();
  localStorage.setItem('auth-token', 'existing');

  assert.equal(storeAuthToken(undefined), false);
  assert.equal(storeAuthToken(''), false);
  assert.equal(storeAuthToken({ token: 'x' }), false);
  assert.equal(localStorage.getItem('auth-token'), 'existing');
});

test('getStoredAuthToken: an expired token is dropped and the expiry is announced once', () => {
  localStorage.clear();
  const now = Math.floor(Date.now() / 1000);
  localStorage.setItem('auth-token', makeToken({ iat: now - 7200, exp: now - 3600 }));

  let expiries = 0;
  const onExpired = () => {
    expiries += 1;
  };
  window.addEventListener(AUTH_SESSION_EXPIRED_EVENT, onExpired);

  const token = getStoredAuthToken();

  window.removeEventListener(AUTH_SESSION_EXPIRED_EVENT, onExpired);
  assert.equal(token, null, 'an expired token must not be handed to a request');
  assert.equal(localStorage.getItem('auth-token'), null);
  assert.equal(expiries, 1);
});

test('getStoredAuthToken: a live token is returned and left in storage', () => {
  localStorage.clear();
  const now = Math.floor(Date.now() / 1000);
  const token = makeToken({ iat: now, exp: now + 600 });
  localStorage.setItem('auth-token', token);

  assert.equal(getStoredAuthToken(), token);
  assert.equal(localStorage.getItem('auth-token'), token);
});

test('storeAuthToken: a login survives a localStorage that silently ignores writes', () => {
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {});
  try {
    const now = Math.floor(Date.now() / 1000);
    const token = makeToken({ iat: now, exp: now + 600 });

    assert.equal(storeAuthToken(token), true);
    assert.equal(localStorage.getItem('auth-token'), null);
    // The page must keep using the token it just received, not the stale
    // persisted one (which is what produced "session expired" after login).
    assert.equal(getStoredAuthToken(), token);
  } finally {
    setItem.mockRestore();
  }
});

test('storeAuthToken: a token other than the one in storage wins for this page', () => {
  const now = Math.floor(Date.now() / 1000);
  const stale = makeToken({ iat: now - 7200, exp: now - 3600 });
  const fresh = makeToken({ iat: now, exp: now + 600 });
  localStorage.setItem('auth-token', stale);

  storeAuthToken(fresh);

  assert.equal(getStoredAuthToken(), fresh);
  assert.equal(localStorage.getItem('auth-token'), fresh);
});

test('getStoredAuthToken: a newer persisted token is adopted instead of expiring the page', () => {
  const now = Math.floor(Date.now() / 1000);
  const aged = makeToken({ iat: now - 7200, exp: now - 3600 });
  const rotated = makeToken({ iat: now, exp: now + 600 });
  // This page last saw `aged`; another tab has since rotated the stored token.
  storeAuthToken(aged);
  localStorage.setItem('auth-token', rotated);
  let expiries = 0;
  const onExpired = () => {
    expiries += 1;
  };
  window.addEventListener(AUTH_SESSION_EXPIRED_EVENT, onExpired);

  try {
    assert.equal(getStoredAuthToken(), rotated);
    assert.equal(expiries, 0);
  } finally {
    window.removeEventListener(AUTH_SESSION_EXPIRED_EVENT, onExpired);
  }
});

test('expireAuthSession: a late response for an old token cannot end a newer session', () => {
  const now = Math.floor(Date.now() / 1000);
  const oldToken = makeToken({ iat: now - 7200, exp: now - 3600 });
  const freshToken = makeToken({ iat: now, exp: now + 600 });
  storeAuthToken(freshToken);
  let expiries = 0;
  const onExpired = () => {
    expiries += 1;
  };
  window.addEventListener(AUTH_SESSION_EXPIRED_EVENT, onExpired);

  try {
    expireAuthSession('late response', oldToken);

    assert.equal(getStoredAuthToken(), freshToken);
    assert.equal(localStorage.getItem('auth-token'), freshToken);
    assert.equal(expiries, 0);
  } finally {
    window.removeEventListener(AUTH_SESSION_EXPIRED_EVENT, onExpired);
  }
});

test('getAuthTokenRefreshDelay: refresh is scheduled at the halfway point of the lifetime', () => {
  const now = Math.floor(Date.now() / 1000);
  const token = makeToken({ iat: now, exp: now + 600 }); // halfway = +300s

  const delay = getAuthTokenRefreshDelay(token);
  assert.ok(delay !== null);
  assert.ok(Math.abs(delay - 300_000) < 2_000, `expected ~300000ms, got ${delay}`);
});

test('getAuthTokenRefreshDelay: an already-past refresh point schedules immediately, never negative', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(getAuthTokenRefreshDelay(makeToken({ iat: now - 600, exp: now - 300 })), 0);
});

test('getAuthTokenRefreshDelay: an unreadable token schedules nothing', () => {
  // null means "no refresh timer", which is distinct from 0 ("refresh now").
  assert.equal(getAuthTokenRefreshDelay('not-a-jwt'), null);
  assert.equal(getAuthTokenRefreshDelay(null), null);
});
