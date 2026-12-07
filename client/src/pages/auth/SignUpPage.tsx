import { SignUp } from '@clerk/react';
import { AuthLoading, CenteredMessage, useAppAuth } from '@/lib/auth';
import SmartSchedulerLogo from '@/components/SmartSchedulerLogo';

/**
 * Clerk's prebuilt sign-up. Our users row is created on the first API call
 * (or by the user.created webhook, whichever comes first), so there is
 * nothing to do here after Clerk finishes.
 */
export default function SignUpPage() {
  const auth = useAppAuth();
  if (auth.unavailableReason) {
    return (
      <CenteredMessage>
        <h1 className="text-xl font-semibold">Sign-up is unavailable</h1>
        <p className="text-muted-foreground">{auth.unavailableReason}</p>
      </CenteredMessage>
    );
  }
  if (!auth.available) return <AuthLoading />;
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-6 bg-muted/30 p-6">
      <SmartSchedulerLogo />
      <SignUp routing="path" path="/sign-up" signInUrl="/sign-in" />
    </div>
  );
}
