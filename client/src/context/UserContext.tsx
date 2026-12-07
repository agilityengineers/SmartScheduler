/**
 * The signed-in user's SmartScheduler record (users row, organization, team).
 *
 * Who is signed in comes from Clerk (see lib/auth.tsx); this context loads
 * our own record for that person from /api/users/current. Nothing is cached
 * in localStorage any more: the Clerk session is the only source of truth,
 * so signing out in another tab or deleting the account takes effect here.
 */
import React, { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { queryClient } from '@/lib/queryClient';
import { useAppAuth } from '@/lib/auth';
import { UserRole } from '@shared/schema';

export interface User {
  id: number;
  username: string;
  email: string;
  displayName: string | null;
  profilePicture: string | null;
  avatarColor: string | null;
  bio: string | null;
  role: string;
  organizationId: number | null;
  teamId: number | null;
}

export interface Organization {
  id: number;
  name: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Team {
  id: number;
  name: string;
  description: string | null;
  organizationId: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Signed in to Clerk, but the server won't give us an account (409 link conflict, 403 deleted). */
export interface AccountProblem {
  status: number;
  message: string;
}

interface UserContextType {
  user: User | null;
  setUser: (user: User | null) => void;
  organization: Organization | null;
  team: Team | null;
  isAdmin: boolean;
  isCompanyAdmin: boolean;
  isTeamManager: boolean;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  loading: boolean;
  error: string | null;
  accountProblem: AccountProblem | null;
}

const UserContext = createContext<UserContextType>({
  user: null,
  setUser: () => {},
  organization: null,
  team: null,
  isAdmin: false,
  isCompanyAdmin: false,
  isTeamManager: false,
  logout: async () => {},
  refreshUser: async () => {},
  loading: false,
  error: null,
  accountProblem: null,
});

export const useUser = () => useContext(UserContext);

type CurrentUserResult = { user: User } | { problem: AccountProblem } | { signedOut: true };

async function fetchCurrentUser(): Promise<CurrentUserResult> {
  const response = await fetch('/api/users/current', { credentials: 'include' });
  if (response.ok) return { user: await response.json() };
  if (response.status === 401) return { signedOut: true };
  let message = response.statusText;
  try {
    message = (await response.json())?.message || message;
  } catch {
    // keep statusText
  }
  return { problem: { status: response.status, message } };
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const response = await fetch(url, { credentials: 'include' });
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

export const UserProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const auth = useAppAuth();
  const [user, setUser] = useState<User | null>(null);
  const [organization, setOrganization] = useState<Organization | null>(null);
  const [team, setTeam] = useState<Team | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accountProblem, setAccountProblem] = useState<AccountProblem | null>(null);
  const loadedFor = useRef<string | null>(null);

  const clear = useCallback(() => {
    setUser(null);
    setOrganization(null);
    setTeam(null);
  }, []);

  const loadDetails = useCallback(async (current: User) => {
    const [org, teamData] = await Promise.all([
      current.organizationId ? fetchJson<Organization>(`/api/organizations/${current.organizationId}`) : null,
      current.teamId ? fetchJson<Team>(`/api/teams/${current.teamId}`) : null,
    ]);
    setOrganization(org);
    setTeam(teamData);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const result = await fetchCurrentUser();
      if ('user' in result) {
        setAccountProblem(null);
        setUser(result.user);
        await loadDetails(result.user);
      } else {
        clear();
        setAccountProblem('problem' in result ? result.problem : null);
      }
    } catch (e) {
      setError((e as Error).message || 'Could not load your account');
    }
  }, [clear, loadDetails]);

  // Load (or clear) our record whenever the Clerk user changes.
  useEffect(() => {
    // Drop the pre-Clerk cache so a stale user never flashes on screen.
    localStorage.removeItem('user');

    if (!auth.isLoaded) {
      setLoading(true);
      return;
    }
    if (!auth.isSignedIn || !auth.clerkUserId) {
      if (loadedFor.current) queryClient.clear(); // signed out (maybe in another tab)
      loadedFor.current = null;
      clear();
      setAccountProblem(null);
      setLoading(false);
      return;
    }
    if (loadedFor.current === auth.clerkUserId) return;
    loadedFor.current = auth.clerkUserId;
    queryClient.clear(); // never show the previous person's data
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [auth.isLoaded, auth.isSignedIn, auth.clerkUserId, clear, load]);

  const refreshUser = useCallback(async () => {
    if (!auth.isSignedIn) return;
    await load();
    queryClient.invalidateQueries({ queryKey: ['/api/users'] });
  }, [auth.isSignedIn, load]);

  const logout = useCallback(async () => {
    clear();
    queryClient.clear();
    await auth.signOut(); // Clerk returns the browser to "/"
  }, [auth, clear]);

  // Only show a user while Clerk says someone is signed in. On sign-out Clerk
  // navigates before our effect clears state; without this, pages would
  // render once more for a signed-out browser and fire requests that 401.
  const currentUser = auth.isSignedIn ? user : null;
  const role = currentUser?.role?.toLowerCase();
  const isAdmin = role === UserRole.ADMIN.toLowerCase();
  const isCompanyAdmin = role === UserRole.COMPANY_ADMIN.toLowerCase();
  const isTeamManager = role === UserRole.TEAM_MANAGER.toLowerCase();

  return (
    <UserContext.Provider
      value={{
        user: currentUser,
        setUser,
        organization,
        team,
        isAdmin,
        isCompanyAdmin,
        isTeamManager,
        logout,
        refreshUser,
        loading,
        error,
        accountProblem,
      }}
    >
      {children}
    </UserContext.Provider>
  );
};
