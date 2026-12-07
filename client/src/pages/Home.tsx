import { Redirect } from 'wouter';
import AppHeader from '@/components/layout/AppHeader';
import Footer from '@/components/layout/Footer';
import LandingPage from '@/components/landing/LandingPage';
import { useUser } from '@/context/UserContext';

/**
 * "/" - the marketing page for visitors.
 *
 * Signed-in users used to get a second list of their booking links here,
 * titled "Scheduling" and calling them "event types", next to the Booking
 * Links screen at /booking that listed the same rows. There is one screen now:
 * a signed-in user is sent to /booking.
 */
export default function Home() {
  const { user } = useUser();

  if (user) return <Redirect to="/booking" replace />;

  return (
    <div className="min-h-screen flex flex-col">
      <AppHeader />
      <LandingPage />
      <Footer />
    </div>
  );
}
