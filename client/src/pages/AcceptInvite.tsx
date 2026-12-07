/**
 * /accept-invite?token=… : join SmartScheduler from an admin's invitation.
 *
 * Sign-up and sign-in are Clerk's. This page shows who the invitation is
 * for, sends the person to Clerk (and back here afterwards), then accepts the
 * invitation into the signed-in account, which picks up the invited company,
 * team, role and any free access.
 */
import { useEffect, useState } from 'react';
import { useLocation, useSearch } from 'wouter';
import { SignOutButton } from '@clerk/react';
import { AlertCircle, CheckCircle2, Gift } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AuthLoading, useAppAuth } from '@/lib/auth';
import { useUser } from '@/context/UserContext';

interface InviteInfo {
  valid: boolean;
  status: string;
  message?: string;
  email?: string;
  role?: string;
  isComped?: boolean;
}

export default function AcceptInvite() {
  const [, navigate] = useLocation();
  const token = (new URLSearchParams(useSearch()).get('token') || '').trim();
  const auth = useAppAuth();
  const { user, refreshUser } = useUser();
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mismatch, setMismatch] = useState(false);
  const [accepted, setAccepted] = useState(false);

  useEffect(() => {
    if (!token) {
      setInvite({ valid: false, status: 'missing', message: 'No invitation token found in the link. Please ask your administrator for a new invitation.' });
      return;
    }
    fetch(`/api/invitations/${encodeURIComponent(token)}`)
      .then((r) => r.json())
      .then(setInvite)
      .catch(() => setInvite({ valid: false, status: 'error', message: 'Could not check this invitation. Please try again.' }));
  }, [token]);

  const accept = async () => {
    setAccepting(true);
    setError(null);
    try {
      const res = await fetch(`/api/invitations/${encodeURIComponent(token)}/accept`, { method: 'POST', credentials: 'include' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMismatch(body?.status === 'email_mismatch');
        setError(body?.message || 'Could not accept the invitation.');
        return;
      }
      setAccepted(true);
      await refreshUser();
      setTimeout(() => navigate('/'), 1200);
    } finally {
      setAccepting(false);
    }
  };

  // Back from Clerk already signed in: accept straight away.
  const signedInEmail = user?.email?.toLowerCase();
  const matches = !!invite?.email && signedInEmail === invite.email.toLowerCase();
  useEffect(() => {
    if (invite?.valid && auth.isSignedIn && user && matches && !accepted && !accepting && !error) accept();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invite?.valid, auth.isSignedIn, user?.id, matches]);

  if (!invite || !auth.isLoaded || (auth.isSignedIn && !user)) return <AuthLoading />;

  const here = `/accept-invite?token=${encodeURIComponent(token)}`;
  const withReturn = (path: string) => `${path}?redirect_url=${encodeURIComponent(here)}`;

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/30 p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{accepted ? 'Welcome aboard' : "You're invited to SmartScheduler"}</CardTitle>
          {invite.valid && invite.email && !accepted && (
            <CardDescription>This invitation is for <strong>{invite.email}</strong>.</CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {!invite.valid && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{invite.message || 'This invitation is no longer valid.'}</AlertDescription>
            </Alert>
          )}

          {invite.valid && invite.isComped && !accepted && (
            <Alert>
              <Gift className="h-4 w-4" />
              <AlertDescription>Your account includes complimentary access.</AlertDescription>
            </Alert>
          )}

          {accepted && (
            <Alert>
              <CheckCircle2 className="h-4 w-4" />
              <AlertDescription>Invitation accepted. Taking you to your dashboard…</AlertDescription>
            </Alert>
          )}

          {error && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {invite.valid && !auth.isSignedIn && (
            <p className="text-sm text-muted-foreground">
              Create your account with <strong>{invite.email}</strong> (or sign in if you already have one). You'll come back here to finish.
            </p>
          )}

          {invite.valid && auth.isSignedIn && user && !accepted && (
            <p className="text-sm text-muted-foreground">Signed in as <strong>{user.email}</strong>.</p>
          )}
        </CardContent>
        <CardFooter className="flex flex-col gap-2">
          {!invite.valid && (
            <Button className="w-full" onClick={() => navigate('/sign-in')}>Go to sign in</Button>
          )}
          {invite.valid && !auth.isSignedIn && (
            <>
              <Button className="w-full" onClick={() => navigate(withReturn('/sign-up'))}>Create account</Button>
              <Button className="w-full" variant="outline" onClick={() => navigate(withReturn('/sign-in'))}>I already have an account</Button>
            </>
          )}
          {invite.valid && auth.isSignedIn && user && !accepted && !mismatch && (
            <Button className="w-full" disabled={accepting} onClick={accept}>
              {accepting ? 'Accepting…' : 'Accept invitation'}
            </Button>
          )}
          {mismatch && (
            <SignOutButton redirectUrl={withReturn('/sign-in')}>
              <Button className="w-full" variant="outline">Sign in with {invite.email}</Button>
            </SignOutButton>
          )}
        </CardFooter>
      </Card>
    </div>
  );
}
