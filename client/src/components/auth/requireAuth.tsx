import type { ComponentType, FC } from 'react';
import { RedirectToSignIn, SignOutButton } from '@clerk/react';
import { Button } from '@/components/ui/button';
import { AuthLoading, CenteredMessage, useAppAuth } from '@/lib/auth';
import { useUser } from '@/context/UserContext';

/**
 * Wrap a page that needs a signed-in user. Signed-out visitors go to Clerk's
 * sign-in page and come back here afterwards. The server enforces the same
 * thing on every /api call; this only keeps people off pages that would fail.
 *
 * Call it at module level (`const Events = requireAuth(ScheduledEvents)`),
 * never inside a render, so the page isn't remounted on every render.
 */
export function requireAuth<P extends object>(Page: ComponentType<P>): FC<P> {
  function Protected(props: P) {
    const auth = useAppAuth();
    const { user, loading, accountProblem, error, refreshUser } = useUser();

    if (auth.unavailableReason) {
      return (
        <CenteredMessage>
          <h1 className="text-xl font-semibold">Sign-in is unavailable</h1>
          <p className="text-muted-foreground">{auth.unavailableReason}</p>
        </CenteredMessage>
      );
    }
    if (!auth.isLoaded) return <AuthLoading />;
    if (!auth.isSignedIn) return <RedirectToSignIn />;
    if (loading && !user) return <AuthLoading />;
    if (accountProblem) return <AccountProblemScreen status={accountProblem.status} message={accountProblem.message} />;
    if (!user) {
      return (
        <CenteredMessage>
          <h1 className="text-xl font-semibold">We couldn't load your account</h1>
          <p className="text-muted-foreground">{error || 'Please try again in a moment.'}</p>
          <Button onClick={() => refreshUser()}>Try again</Button>
        </CenteredMessage>
      );
    }
    return <Page {...props} />;
  }
  Protected.displayName = `requireAuth(${Page.displayName || Page.name || 'Page'})`;
  return Protected;
}

/**
 * Signed in to Clerk, but the server refused the account: 403 when it was
 * deleted, 409 when it can't be safely matched to an existing record (for
 * example an unverified email that belongs to someone else's account).
 */
export function AccountProblemScreen({ status, message }: { status: number; message: string }) {
  const title = status === 403 ? 'This account is no longer active' : "We couldn't connect your sign-in to an account";
  return (
    <CenteredMessage>
      <h1 className="text-xl font-semibold">{title}</h1>
      <p className="text-muted-foreground">{message}</p>
      <p className="text-sm text-muted-foreground">If you think this is a mistake, contact support and mention the email you signed in with.</p>
      <SignOutButton redirectUrl="/">
        <Button variant="outline">Sign out</Button>
      </SignOutButton>
    </CenteredMessage>
  );
}
