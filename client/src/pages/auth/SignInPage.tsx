import { SignIn } from '@clerk/react';
import { AuthLoading, CenteredMessage, useAppAuth } from '@/lib/auth';
import SmartSchedulerLogo from '@/components/SmartSchedulerLogo';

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
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-6 bg-muted/30 p-6">
      <SmartSchedulerLogo />
      <SignIn routing="path" path="/sign-in" signUpUrl="/sign-up" />
    </div>
  );
}
