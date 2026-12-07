import { SignIn } from '@clerk/react';
import { AuthLoading, CenteredMessage, useAppAuth } from '@/lib/auth';
import SmartSchedulerLogo from '@/components/SmartSchedulerLogo';

/** Reasons an auto-login link sends someone here (server/routes/autoLogin.ts). */
const LINK_ERRORS: Record<string, string> = {
  expired: 'That sign-in link has expired. Sign in below, or ask your administrator for a new link.',
  revoked: 'That sign-in link was revoked. Sign in below, or ask your administrator for a new link.',
  rate_limited: 'Too many attempts with sign-in links. Wait a few minutes, or sign in below.',
  account_not_migrated: "That account hasn't been moved to the new sign-in yet. Sign in below with your email, or contact support.",
  invalid_link: "That sign-in link isn't valid. Sign in below.",
  server_error: 'Something went wrong with that sign-in link. Sign in below.',
};

/**
 * Clerk's prebuilt sign-in. Which methods it offers (email, password, Google,
 * LinkedIn, Microsoft, passkeys, two-factor) is set in the Clerk dashboard,
 * not here.
 */
export default function SignInPage() {
  const auth = useAppAuth();
  if (auth.unavailableReason) {
    return (
      <CenteredMessage>
        <h1 className="text-xl font-semibold">Sign-in is unavailable</h1>
        <p className="text-muted-foreground">{auth.unavailableReason}</p>
      </CenteredMessage>
    );
  }
  if (!auth.available) return <AuthLoading />;
  const linkError = new URLSearchParams(window.location.search).get('link_error');
  const linkMessage = linkError ? LINK_ERRORS[linkError] || LINK_ERRORS.invalid_link : null;
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-6 bg-muted/30 p-6">
      <SmartSchedulerLogo />
      {linkMessage && (
        <p role="alert" className="max-w-sm rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {linkMessage}
        </p>
      )}
      <SignIn routing="path" path="/sign-in" signUpUrl="/sign-up" />
    </div>
  );
}
