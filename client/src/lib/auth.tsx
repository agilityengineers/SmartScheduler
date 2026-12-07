/**
 * Sign-in for the app, provided by Clerk.
 *
 * Everything else in the client reads auth through useAppAuth() rather than
 * Clerk's hooks, for two reasons:
 *
 *  1. Invitee pages (booking, poll, routing form) never load Clerk. They are
 *     public, they are embedded in iframes on partners' sites, and an invitee
 *     has no reason to download a third-party sign-in script. Clerk is
 *     mounted the first time the browser is on any other page.
 *  2. If Clerk can't start (no key configured, blocked script), pages still
 *     render and the protected ones explain why instead of crashing.
 *
 * API calls: installAuthFetch() adds `Authorization: Bearer <session token>`
 * to same-origin /api requests. Clerk refreshes its __session cookie in the
 * background, but a tab waking from sleep can send one that has just
 * expired; getToken() always returns a fresh one. The cookie still works as
 * a fallback for anything that doesn't go through fetch.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ClerkProvider, useAuth, useClerk } from '@clerk/react';
import { useLocation } from 'wouter';
import { navigate } from 'wouter/use-browser-location';

export interface AppAuth {
  /** false until we know whether someone is signed in */
  isLoaded: boolean;
  isSignedIn: boolean;
  clerkUserId: string | null;
  /** Clerk is running on this page */
  available: boolean;
  /** why Clerk isn't running, when it should be */
  unavailableReason: string | null;
  signOut: () => Promise<void>;
}

const signedOut: AppAuth = {
  isLoaded: true,
  isSignedIn: false,
  clerkUserId: null,
  available: false,
  unavailableReason: null,
  signOut: async () => {},
};

const AuthContext = createContext<AppAuth>(signedOut);

export const useAppAuth = () => useContext(AuthContext);

export const SIGN_IN_URL = '/sign-in';
export const SIGN_UP_URL = '/sign-up';

/**
 * Pages an invitee opens from a link someone sent them. Keep in step with the
 * public routes in App.tsx. `/booking` on its own is the host's booking-link
 * manager, so it is NOT an invitee page.
 */
export function isInviteePath(pathname: string): boolean {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  if ((parts[0] === 'poll' || parts[0] === 'route') && parts.length === 2) return true;
  if (parts[0] === 'booking') return parts.length === 2; // legacy /booking/:slug
  // /:user/booking[/:slug], /team/:team/booking[/:slug], /:org/:team/booking[/:slug]
  const at = parts.indexOf('booking');
  return at >= 1 && at <= 2 && parts.length <= at + 2;
}

// --- Session token on API requests -------------------------------------------

let tokenGetter: (() => Promise<string | null>) | null = null;
let fetchInstalled = false;

function isSameOriginApi(input: RequestInfo | URL): boolean {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, window.location.href);
    return url.origin === window.location.origin && url.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

export function installAuthFetch() {
  if (fetchInstalled || typeof window === 'undefined') return;
  fetchInstalled = true;
  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const getter = tokenGetter;
    if (!getter || !isSameOriginApi(input)) return originalFetch(input, init);

    let token: string | null = null;
    try {
      token = await getter();
    } catch {
      // Fall back to the cookie.
    }
    if (!token) return originalFetch(input, init);

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
    if (input instanceof Request) return originalFetch(new Request(input, { ...init, headers }));
    return originalFetch(input, { ...init, headers });
  };
}

// --- Providers ----------------------------------------------------------------

interface AuthConfig {
  publishableKey: string | null;
}

let configPromise: Promise<AuthConfig> | null = null;

function loadAuthConfig(): Promise<AuthConfig> {
  if (!configPromise) {
    configPromise = fetch('/api/public/auth-config', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((body) => ({ publishableKey: typeof body?.publishableKey === 'string' ? body.publishableKey : null }))
      .catch((error) => {
        configPromise = null; // let a later page try again
        throw error;
      });
  }
  return configPromise;
}

/** Feeds Clerk's state into AuthContext and the fetch wrapper. */
function ClerkBridge({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const clerk = useClerk();
  const clerkRef = useRef(clerk);
  clerkRef.current = clerk;

  // Set during render, not in an effect: child effects run first and
  // their requests need the token.
  tokenGetter = isSignedIn
    ? async () => (clerkRef.current.session ? await clerkRef.current.session.getToken() : null)
    : null;

  useEffect(() => () => {
    tokenGetter = null;
  }, []);

  const value = useMemo<AppAuth>(
    () => ({
      isLoaded,
      isSignedIn: !!isSignedIn,
      clerkUserId: userId ?? null,
      available: true,
      unavailableReason: null,
      signOut: () => clerkRef.current.signOut({ redirectUrl: '/' }),
    }),
    [isLoaded, isSignedIn, userId]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * Mounts Clerk once the browser reaches a page that isn't an invitee page,
 * and keeps it mounted after that.
 */
export function AuthRoot({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const [needClerk, setNeedClerk] = useState(() => !isInviteePath(window.location.pathname));
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);

  useEffect(() => {
    if (!needClerk && !isInviteePath(location)) setNeedClerk(true);
  }, [location, needClerk]);

  useEffect(() => {
    if (!needClerk || config) return;
    let cancelled = false;
    loadAuthConfig()
      .then((c) => !cancelled && setConfig(c))
      .catch((e) => !cancelled && setConfigError(`Could not load sign-in settings (${(e as Error).message}).`));
    return () => {
      cancelled = true;
    };
  }, [needClerk, config]);

  if (!needClerk) {
    return <AuthContext.Provider value={signedOut}>{children}</AuthContext.Provider>;
  }

  if (!config) {
    const value: AppAuth = configError
      ? { ...signedOut, unavailableReason: configError }
      : { ...signedOut, isLoaded: false };
    return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
  }

  if (!config.publishableKey) {
    return (
      <AuthContext.Provider value={{ ...signedOut, unavailableReason: 'Sign-in is not configured on this server (CLERK_PUBLISHABLE_KEY is missing).' }}>
        {children}
      </AuthContext.Provider>
    );
  }

  return (
    <ClerkProvider
      publishableKey={config.publishableKey}
      routerPush={(to) => navigate(to)}
      routerReplace={(to) => navigate(to, { replace: true })}
      signInUrl={SIGN_IN_URL}
      signUpUrl={SIGN_UP_URL}
      signInFallbackRedirectUrl="/"
      signUpFallbackRedirectUrl="/"
      afterSignOutUrl="/"
      appearance={{
        variables: {
          colorPrimary: 'hsl(180 70% 35%)',
          borderRadius: '0.5rem',
        },
      }}
    >
      <ClerkBridge>{children}</ClerkBridge>
    </ClerkProvider>
  );
}

// --- Shared bits for auth screens --------------------------------------------

export function CenteredMessage({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="max-w-md text-center space-y-3">{children}</div>
    </div>
  );
}

export function AuthLoading() {
  return (
    <CenteredMessage>
      <div className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
    </CenteredMessage>
  );
}
