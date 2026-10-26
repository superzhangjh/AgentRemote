import { useEffect } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/modules/auth/context/AuthContext';
import { storeAuthToken } from '@/shared/authToken';

// Rebinding t models translation updates without making auth depend on its identity.
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/userSettings', () => ({ hydrateUserPreferences: vi.fn(), resetUserPreferences: vi.fn() }));
vi.mock('@/shared/chatDrafts', () => ({ hydrateChatDrafts: vi.fn(), resetChatDrafts: vi.fn() }));

const token = (id: string) => `header.${Buffer.from(JSON.stringify({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 604800, id })).toString('base64url')}.signature`;

test('auth initialization settles and token rotation preserves the mounted workspace', async () => {
  localStorage.setItem('auth-token', token('initial'));
  const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(
    url.includes('/auth/user') ? { user: { id: 1, username: 'test' } }
      : url.includes('onboarding') ? { hasCompletedOnboarding: true } : { needsSetup: false },
  ), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  let mounts = 0;
  function Workspace() {
    useEffect(() => { mounts += 1; }, []);
    return <div>workspace</div>;
  }
  function Gate() {
    const { isLoading, user } = useAuth();
    return isLoading ? <div>CloudCLI</div> : user ? <Workspace /> : <div>login</div>;
  }
  try {
    const view = render(<AuthProvider><Gate /></AuthProvider>);
    await waitFor(() => expect(view.queryByText('workspace')).not.toBeNull());
    const initialCalls = fetchMock.mock.calls.length;
    await act(async () => { expect(storeAuthToken(token('rotated'))).toBe(true); });
    await waitFor(() => expect(view.queryByText('workspace')).not.toBeNull());
    expect(mounts).toBe(1);
    expect(fetchMock.mock.calls.length).toBe(initialCalls);
  } finally {
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});
