import { Switch, Route, Redirect, useSearch } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { UserProvider } from "@/context/UserContext";
import { TutorialProvider, useTutorial } from "@/contexts/TutorialContext";
import Tutorial from "@/components/tutorial/Tutorial";
import TutorialWelcomeModal from "@/components/tutorial/TutorialWelcomeModal";
import TourManager from "@/components/tutorial/TourManager";
import NotFound from "@/pages/not-found";
import Home from "@/pages/Home";
import ScheduledEvents from "@/pages/ScheduledEvents";
import BookingLinks from "@/pages/BookingLinks";
import Settings from "@/pages/Settings";
import Availability from "@/pages/Availability";
import AcceptInvite from "@/pages/AcceptInvite";
import SignInPage from "@/pages/auth/SignInPage";
import SignUpPage from "@/pages/auth/SignUpPage";
import { AuthLoading, AuthRoot, useAppAuth } from "@/lib/auth";
import { requireAuth } from "@/components/auth/requireAuth";
import AdminDashboard from "@/pages/AdminDashboard";
import UserManagementDashboard from "@/pages/UserManagementDashboard";
import SubscriptionManagement from "@/pages/admin/SubscriptionManagement";
import StripeProductsManager from "@/pages/admin/StripeProductsManager";
import OrganizationDashboard from "@/pages/OrganizationDashboard";
import TeamDashboard from "@/pages/TeamDashboard";
import Integrations from "@/pages/Integrations";
import Profile from "@/pages/Profile";
import HelpSupport from "@/pages/HelpSupport";
import Contacts from "@/pages/Contacts";
import Workflows from "@/pages/Workflows";
import Analytics from "@/pages/Analytics";
import { PublicBookingPage } from "@/components/booking/PublicBookingPage";
import { PublicPollPage } from "@/components/booking/PublicPollPage";
import { PublicRoutingForm } from "@/components/booking/PublicRoutingForm";
import PublicUserLanding from "@/pages/PublicUserLanding";
import PublicTeamLanding from "@/pages/PublicTeamLanding";
import MeetingPolls from "@/pages/MeetingPolls";
import RoutingForms from "@/pages/RoutingForms";
import BookingsManagement from "@/pages/BookingsManagement";
import DiagnosticPage from "@/pages/DiagnosticPage";
import TeamScheduling from "@/pages/TeamScheduling";

// Legal pages
import PrivacyPolicy from "@/pages/legal/PrivacyPolicy";
import TermsOfService from "@/pages/legal/TermsOfService";

// Documentation and tutorial pages
import ApiDocumentation from "@/pages/documentation/ApiDocumentation";
import AdminGuide from "@/pages/documentation/AdminGuide";
import GettingStartedGuide from "@/pages/documentation/GettingStartedGuide";
import KnowledgeBase from "@/pages/documentation/KnowledgeBase";
import ArticlePage from "@/pages/documentation/ArticlePage";
import CalendarGettingStarted from "@/pages/tutorials/CalendarGettingStarted";
import BookingLinksTutorial from "@/pages/tutorials/BookingLinksTutorial";
import TeamSchedulingTutorial from "@/pages/tutorials/TeamSchedulingTutorial";

// App pages: signed-in users only (the API enforces the same).
const ProtectedScheduledEvents = requireAuth(ScheduledEvents);
const ProtectedBookingLinks = requireAuth(BookingLinks);
const ProtectedSettings = requireAuth(Settings);
const ProtectedAvailability = requireAuth(Availability);
const ProtectedAdminDashboard = requireAuth(AdminDashboard);
const ProtectedUserManagementDashboard = requireAuth(UserManagementDashboard);
const ProtectedSubscriptionManagement = requireAuth(SubscriptionManagement);
const ProtectedStripeProductsManager = requireAuth(StripeProductsManager);
const ProtectedOrganizationDashboard = requireAuth(OrganizationDashboard);
const ProtectedTeamDashboard = requireAuth(TeamDashboard);
const ProtectedIntegrations = requireAuth(Integrations);
const ProtectedProfile = requireAuth(Profile);
const ProtectedContacts = requireAuth(Contacts);
const ProtectedWorkflows = requireAuth(Workflows);
const ProtectedAnalytics = requireAuth(Analytics);
const ProtectedMeetingPolls = requireAuth(MeetingPolls);
const ProtectedRoutingForms = requireAuth(RoutingForms);
const ProtectedBookingsManagement = requireAuth(BookingsManagement);
const ProtectedDiagnosticPage = requireAuth(DiagnosticPage);
const ProtectedTeamScheduling = requireAuth(TeamScheduling);
const ProtectedHome = requireAuth(Home);

/** "/" is the marketing page when signed out and the dashboard when signed in. */
function HomeRoute() {
  const auth = useAppAuth();
  if (auth.isSignedIn) return <ProtectedHome />;
  if (!auth.isLoaded) return <AuthLoading />;
  return <Home />;
}

/** Old auth URLs (bookmarks, emails already sent) land on Clerk's screens. */
function LegacyAuthRedirect({ to }: { to: string }) {
  const search = useSearch();
  const redirect = new URLSearchParams(search).get("redirect");
  return <Redirect to={redirect && redirect.startsWith("/") ? `${to}?redirect_url=${encodeURIComponent(redirect)}` : to} replace />;
}

function Router() {
  return (
    <Switch>
      <Route path="/" component={HomeRoute} />
      <Route path="/events" component={ProtectedScheduledEvents} />
      <Route path="/booking" component={ProtectedBookingLinks} />
      {/* Legacy route format - maintain backward compatibility */}
      <Route path="/booking/:slug" component={({ params }) => <PublicBookingPage slug={params.slug} />} />
      {/* Public team landing page - /team/{teamSlug}/booking */}
      <Route path="/team/:teamSlug/booking" component={({ params }) => <PublicTeamLanding teamSlug={params.teamSlug} />} />
      {/* Team booking with team path - /team/{teamSlug}/booking/{slug} */}
      <Route path="/team/:teamSlug/booking/:slug" component={({ params }) => <PublicBookingPage slug={params.slug} userPath={`team/${params.teamSlug}`} />} />
      {/* Public team landing page with org - /{orgSlug}/{teamSlug}/booking */}
      <Route path="/:orgSlug/:teamSlug/booking" component={({ params }) => <PublicTeamLanding teamSlug={params.teamSlug} orgSlug={params.orgSlug} />} />
      {/* Team booking with org+team path - /{orgSlug}/{teamSlug}/booking/{slug} */}
      <Route path="/:orgSlug/:teamSlug/booking/:slug" component={({ params }) => <PublicBookingPage slug={params.slug} userPath={`${params.orgSlug}/${params.teamSlug}`} />} />
      {/* Public user landing page - shows all personal event types */}
      <Route path="/:userPath/booking" component={({ params }) => <PublicUserLanding userPath={params.userPath} />} />
      {/* Personal booking link - firstname.lastname/booking/slug */}
      <Route path="/:userPath/booking/:slug" component={({ params }) => <PublicBookingPage slug={params.slug} userPath={params.userPath} />} />
      <Route path="/bookings" component={ProtectedBookingsManagement} />
      <Route path="/meeting-polls" component={ProtectedMeetingPolls} />
      <Route path="/poll/:slug" component={({ params }) => <PublicPollPage slug={params.slug} />} />
      <Route path="/route/:slug" component={({ params }) => <PublicRoutingForm slug={params.slug} />} />
      <Route path="/routing" component={ProtectedRoutingForms} />
      <Route path="/team-scheduling" component={ProtectedTeamScheduling} />
      <Route path="/availability" component={ProtectedAvailability} />
      <Route path="/settings" component={ProtectedSettings} />
      <Route path="/integrations" component={ProtectedIntegrations} />
      <Route path="/contacts" component={ProtectedContacts} />
      <Route path="/workflows" component={ProtectedWorkflows} />
      <Route path="/analytics" component={ProtectedAnalytics} />
      {/* Sign-in and sign-up are Clerk's prebuilt screens (sub-paths are its own steps) */}
      <Route path="/sign-in/*?" component={SignInPage} />
      <Route path="/sign-up/*?" component={SignUpPage} />
      <Route path="/accept-invite" component={AcceptInvite} />
      {/* Retired pre-Clerk auth pages */}
      <Route path="/login">{() => <LegacyAuthRedirect to="/sign-in" />}</Route>
      <Route path="/register">{() => <LegacyAuthRedirect to="/sign-up" />}</Route>
      <Route path="/reset-password">{() => <LegacyAuthRedirect to="/sign-in" />}</Route>
      <Route path="/set-new-password">{() => <LegacyAuthRedirect to="/sign-in" />}</Route>
      <Route path="/verify-email">{() => <LegacyAuthRedirect to="/sign-in" />}</Route>
      <Route path="/change-password">{() => <Redirect to="/profile" replace />}</Route>

      {/* New User Management Dashboard */}
      <Route path="/user-management" component={ProtectedUserManagementDashboard} />
      
      {/* Role-based dashboard routes */}
      <Route path="/admin/subscriptions" component={ProtectedSubscriptionManagement} />
      <Route path="/admin/stripe-products" component={ProtectedStripeProductsManager} />
      <Route path="/admin/:tab?" component={ProtectedAdminDashboard} />
      
      <Route path="/organization" component={ProtectedOrganizationDashboard} />
      <Route path="/organization/teams" component={ProtectedOrganizationDashboard} />
      <Route path="/organization/members" component={ProtectedOrganizationDashboard} />
      
      <Route path="/team" component={ProtectedTeamDashboard} />
      <Route path="/team/members" component={ProtectedTeamDashboard} />
      <Route path="/team/schedule" component={ProtectedTeamDashboard} />
      
      {/* Profile page */}
      <Route path="/profile" component={ProtectedProfile} />
      
      {/* Diagnostic Tools */}
      <Route path="/diagnostic" component={ProtectedDiagnosticPage} />
      
      {/* Help & Support */}
      <Route path="/help" component={HelpSupport} />
      <Route path="/help/documentation/GettingStartedGuide" component={GettingStartedGuide} />
      <Route path="/help/documentation/ApiDocumentation" component={ApiDocumentation} />
      <Route path="/help/documentation/AdminGuide" component={AdminGuide} />
      <Route path="/help/documentation/KnowledgeBase" component={KnowledgeBase} />
      <Route path="/help/documentation/article/:articleId" component={ArticlePage} />
      <Route path="/help/tutorials/calendar-getting-started" component={CalendarGettingStarted} />
      <Route path="/help/tutorials/booking-links" component={BookingLinksTutorial} />
      <Route path="/help/tutorials/team-scheduling" component={TeamSchedulingTutorial} />
      
      {/* Legal pages */}
      <Route path="/privacy-policy" component={PrivacyPolicy} />
      <Route path="/terms-of-service" component={TermsOfService} />
      
      <Route component={NotFound} />
    </Switch>
  );
}

// Wrapper component to use TutorialContext hooks
const TutorialFeatures = () => {
  const { activeFeatureTour } = useTutorial();
  
  return (
    <>
      <Tutorial />
      <TutorialWelcomeModal />
      <TourManager activeTour={activeFeatureTour} />
    </>
  );
};



function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthRoot>
        <UserProvider>
          <TutorialProvider>
            <Router />
            <TutorialFeatures />
            <Toaster />
          </TutorialProvider>
        </UserProvider>
      </AuthRoot>
    </QueryClientProvider>
  );
}

export default App;
