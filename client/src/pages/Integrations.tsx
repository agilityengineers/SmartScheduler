import { useState, useEffect } from 'react';
import {
  startOAuthConnect,
  useCalendarIntegrations,
  type IntegrationSummary,
  type ManageableIntegrationType,
} from '@/hooks/useCalendarIntegration';
import { queryClient } from '@/lib/queryClient';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CalendarConnect } from '@/components/calendar/CalendarConnect';
import { CalendarManageDialog } from '@/components/calendar/CalendarManageDialog';
import { useUser } from '@/context/UserContext';
import { useToast } from '@/hooks/use-toast';
import AppHeader from '@/components/layout/AppHeader';
import Sidebar from '@/components/layout/Sidebar';
import MobileNavigation from '@/components/layout/MobileNavigation';
import { apiRequest } from '@/lib/queryClient';
import { 
  Video, 
  MessageCircle, 
  CreditCard, 
  CalendarClock,
  Check,
  X,
  Plug,
  Zap,
  AlertTriangle
} from 'lucide-react';

type ConnectionState = 'connected' | 'reconnect' | 'none';

/**
 * How one integration type stands for this user. "reconnect" means the provider
 * stopped honouring every connection of that type (expired or revoked token):
 * the card must not say "Connected" for it.
 */
function connectionState(integrations: IntegrationSummary[], type: string): ConnectionState {
  const rows = integrations.filter(integration => integration.type === type);
  if (rows.some(integration => integration.isConnected)) return 'connected';
  if (rows.some(integration => integration.needsReconnect)) return 'reconnect';
  return 'none';
}

/** Accounts of a type that need attention while another one is still working. */
function attentionCount(integrations: IntegrationSummary[], type: string): number {
  return integrations.filter(
    integration => integration.type === type &&
      (integration.needsReconnect || (integration.isConnected && integration.status === 'error'))
  ).length;
}

/** The status line and buttons shared by the calendar and Zoom cards. */
function ConnectionControls({
  type,
  integrations,
  onConnect,
  onManage,
  onReconnect,
}: {
  type: ManageableIntegrationType;
  integrations: IntegrationSummary[];
  onConnect: () => void;
  onManage: () => void;
  onReconnect?: () => void;
}) {
  const state = connectionState(integrations, type);
  const attention = state === 'connected' ? attentionCount(integrations, type) : 0;

  return (
    <div data-testid={`integration-card-${type}`} data-state={state}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center">
          {state === 'connected' && (
            <>
              <Check className="mr-2 h-5 w-5 text-green-500" />
              <span>Connected</span>
            </>
          )}
          {state === 'reconnect' && (
            <>
              <AlertTriangle className="mr-2 h-5 w-5 text-amber-500" />
              <span>Reconnect needed</span>
            </>
          )}
          {state === 'none' && (
            <>
              <X className="mr-2 h-5 w-5 text-red-500" />
              <span>Not connected</span>
            </>
          )}
        </div>
        <div className="flex gap-2">
          {state === 'connected' && (
            <Button variant="outline" onClick={onManage}>Manage</Button>
          )}
          {state === 'reconnect' && (
            <>
              <Button variant="ghost" onClick={onManage}>Details</Button>
              <Button onClick={onReconnect || onConnect}>Reconnect</Button>
            </>
          )}
          {state === 'none' && (
            <Button onClick={onConnect}>Connect</Button>
          )}
        </div>
      </div>
      {attention > 0 && (
        <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
          {attention === 1 ? '1 account needs attention' : `${attention} accounts need attention`} — open Manage.
        </p>
      )}
    </div>
  );
}

export default function Integrations() {
  const { user } = useUser();
  const { toast } = useToast();
  const { data: calendarIntegrations, isLoading } = useCalendarIntegrations();
  const integrations: IntegrationSummary[] = Array.isArray(calendarIntegrations) ? calendarIntegrations : [];
  const [activeTab, setActiveTab] = useState('calendars');
  const [connectDialogType, setConnectDialogType] = useState<'google' | 'outlook' | 'ical' | 'icloud' | null>(null);
  // "Manage" on a connected integration: the account, its calendars, Disconnect.
  const [manageDialogType, setManageDialogType] = useState<ManageableIntegrationType | null>(null);

  // Sign in again with the provider. Using the same account refreshes the
  // existing connection rather than adding a second one.
  const handleReconnect = async (provider: 'google' | 'outlook' | 'zoom') => {
    try {
      await startOAuthConnect(provider);
    } catch (error) {
      toast({
        title: "Could not start the reconnection",
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive"
      });
    }
  };
  
  // Integration category modals
  const [showZoomModal, setShowZoomModal] = useState(false);
  const [showSlackModal, setShowSlackModal] = useState(false);
  const [showSalesforceModal, setShowSalesforceModal] = useState(false);
  const [showStripeModal, setShowStripeModal] = useState(false);
  const [showZapierModal, setShowZapierModal] = useState(false);
  
  // Form states for integration modals
  const [slackWebhookUrl, setSlackWebhookUrl] = useState('');
  const [slackChannelName, setSlackChannelName] = useState('');
  const [slackNotifyBooking, setSlackNotifyBooking] = useState(true);
  const [slackNotifyCancellation, setSlackNotifyCancellation] = useState(true);
  const [slackNotifyReschedule, setSlackNotifyReschedule] = useState(true);
  const [slackNotifyNoShow, setSlackNotifyNoShow] = useState(false);
  const [slackConnected, setSlackConnected] = useState(false);
  const [slackIntegrationId, setSlackIntegrationId] = useState<number | null>(null);
  const [slackLoading, setSlackLoading] = useState(false);
  const [salesforceClientId, setSalesforceClientId] = useState('');
  const [salesforceClientSecret, setSalesforceClientSecret] = useState('');
  const [stripePublishableKey, setStripePublishableKey] = useState('');
  const [stripeSecretKey, setStripeSecretKey] = useState('');
  const [zapierIntegrationName, setZapierIntegrationName] = useState('');
  const [zapierApiKey, setZapierApiKey] = useState('');
  const [isConnectingZapier, setIsConnectingZapier] = useState(false);
  
  const [isConnectingZoom, setIsConnectingZoom] = useState(false);
  
  const handleZoomConnect = async () => {
    try {
      setIsConnectingZoom(true);
      const response = await fetch('/api/integrations/zoom/auth', { credentials: 'include' });
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.message || 'Failed to start Zoom connection');
      }
      const { authUrl } = await response.json();
      window.location.href = authUrl;
    } catch (error) {
      console.error('Error connecting to Zoom:', error);
      toast({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to connect to Zoom",
        variant: "destructive"
      });
      setIsConnectingZoom(false);
    }
  };
  
  // Handle OAuth callback query parameters. Google and Outlook previously
  // redirected to /settings, which has no calendar UI and no handler, so a
  // completed connection - and, worse, a failed one - looked like nothing
  // happened at all.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const success = params.get('success');
    const error = params.get('error');
    const reason = params.get('reason');

    const providers: Record<string, { label: string; tab: string }> = {
      zoom: { label: 'Zoom', tab: 'video' },
      google: { label: 'Google Calendar', tab: 'calendars' },
      outlook: { label: 'Outlook Calendar', tab: 'calendars' },
    };

    const successProvider = success?.endsWith('_connected')
      ? success.replace('_connected', '')
      : undefined;
    const errorProvider = error?.endsWith('_auth_failed')
      ? error.replace('_auth_failed', '')
      : undefined;

    const matched = successProvider || errorProvider;
    if (!matched || !providers[matched]) {
      return;
    }

    const { label, tab } = providers[matched];
    setActiveTab(tab);

    if (successProvider) {
      toast({
        title: `${label} Connected`,
        description: `Your ${label} account has been connected successfully.`,
      });
    } else {
      toast({
        title: `${label} Connection Failed`,
        description: reason
          ? decodeURIComponent(reason)
          : `Failed to connect to ${label}. Please try again.`,
        variant: "destructive",
      });
    }

    queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
    window.history.replaceState({}, '', '/integrations');
  }, []);

  // Load existing Slack integration
  useEffect(() => {
    async function loadSlack() {
      try {
        const res = await fetch('/api/slack', { credentials: 'include' });
        if (res.ok) {
          const data = await res.json();
          if (data) {
            setSlackConnected(true);
            setSlackIntegrationId(data.id);
            setSlackChannelName(data.channelName || '');
            setSlackNotifyBooking(data.notifyOnBooking ?? true);
            setSlackNotifyCancellation(data.notifyOnCancellation ?? true);
            setSlackNotifyReschedule(data.notifyOnReschedule ?? true);
            setSlackNotifyNoShow(data.notifyOnNoShow ?? false);
          }
        }
      } catch {}
    }
    loadSlack();
  }, []);

  const handleSlackConnect = async () => {
    if (!slackWebhookUrl.startsWith('https://hooks.slack.com/')) {
      toast({ title: 'Invalid URL', description: 'Please enter a valid Slack webhook URL', variant: 'destructive' });
      return;
    }
    setSlackLoading(true);
    try {
      const res = await fetch('/api/slack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          webhookUrl: slackWebhookUrl,
          channelName: slackChannelName,
          notifyOnBooking: slackNotifyBooking,
          notifyOnCancellation: slackNotifyCancellation,
          notifyOnReschedule: slackNotifyReschedule,
          notifyOnNoShow: slackNotifyNoShow,
        }),
      });
      if (!res.ok) throw new Error('Failed to save Slack integration');
      const data = await res.json();
      setSlackConnected(true);
      setSlackIntegrationId(data.id);
      toast({ title: 'Slack Connected', description: 'Slack notifications are now enabled.' });
      setShowSlackModal(false);
    } catch (err) {
      toast({ title: 'Error', description: (err as Error).message, variant: 'destructive' });
    } finally {
      setSlackLoading(false);
    }
  };

  const handleSlackDisconnect = async () => {
    if (!slackIntegrationId) return;
    try {
      await fetch(`/api/slack/${slackIntegrationId}`, { method: 'DELETE', credentials: 'include' });
      setSlackConnected(false);
      setSlackIntegrationId(null);
      setSlackWebhookUrl('');
      toast({ title: 'Disconnected', description: 'Slack integration has been removed.' });
    } catch {
      toast({ title: 'Error', description: 'Failed to disconnect Slack', variant: 'destructive' });
    }
  };

  const handleSlackTest = async () => {
    try {
      const res = await fetch('/api/slack/test', { method: 'POST', credentials: 'include' });
      if (res.ok) {
        toast({ title: 'Test Sent', description: 'Check your Slack channel for the test notification.' });
      } else {
        toast({ title: 'Test Failed', description: 'Could not send test notification.', variant: 'destructive' });
      }
    } catch {
      toast({ title: 'Error', description: 'Failed to send test notification', variant: 'destructive' });
    }
  };
  
  const handleSalesforceConnect = () => {
    // Would connect to Salesforce API in a real implementation
    toast({
      title: "Integration Demo",
      description: "This would connect to Salesforce in a real implementation",
    });
    setShowSalesforceModal(false);
  };
  
  const handleStripeConnect = () => {
    // Would connect to Stripe API in a real implementation
    toast({
      title: "Integration Demo",
      description: "This would connect to Stripe in a real implementation",
    });
    setShowStripeModal(false);
  };
  
  const handleZapierConnect = async () => {
    try {
      setIsConnectingZapier(true);
      
      // Real implementation to connect to Zapier
      const name = zapierIntegrationName || 'My Zapier Integration';
      
      // With apiRequest correctly typed for POST requests
      const response = await fetch('/api/integrations/zapier/connect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
      });
      
      if (response.ok) {
        const data = await response.json();
        // Store the API key to show to the user
        setZapierApiKey(data.apiKey);
        
        toast({
          title: "Success",
          description: "Successfully connected to Zapier",
        });
        
        // We don't close the modal yet because we want to show the API key
      } else {
        toast({
          title: "Error",
          description: "Failed to connect to Zapier",
          variant: "destructive"
        });
      }
    } catch (error) {
      console.error('Error connecting to Zapier:', error);
      toast({
        title: "Error",
        description: "Failed to connect to Zapier: " + (error as Error).message,
        variant: "destructive"
      });
    } finally {
      setIsConnectingZapier(false);
    }
  };
  
  return (
    <div className="flex min-h-screen bg-neutral-50 dark:bg-slate-950">
      <Sidebar className="hidden md:block" />
      
      <div className="flex-1 flex flex-col">
        <AppHeader />
        
        <div className="md:hidden">
          <MobileNavigation onCreateEventClick={() => {}} />
        </div>
        
        <main className="flex-1 container mx-auto px-4 py-8 pb-20 md:pb-8">
          <div className="flex items-center justify-between mb-6">
            <h1 className="text-2xl font-bold text-neutral-900 dark:text-white">Integrations</h1>
          </div>
          
          <div className="mb-8">
            <Tabs defaultValue="calendars" onValueChange={setActiveTab} value={activeTab}>
              <TabsList className="grid grid-cols-4 mb-6">
                <TabsTrigger value="calendars">Calendar</TabsTrigger>
                <TabsTrigger value="video">Video Conferencing</TabsTrigger>
                <TabsTrigger value="messaging">Messaging</TabsTrigger>
                <TabsTrigger value="crm">CRM & Payments</TabsTrigger>
              </TabsList>
              
              {/* Calendar Integrations Tab */}
              <TabsContent value="calendars" className="space-y-4" data-tutorial="calendar-integration">
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {/* Google Calendar Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-red-100 flex items-center justify-center">
                          <span className="text-red-600 font-bold">G</span>
                        </div>
                        Google Calendar
                      </CardTitle>
                      <CardDescription>
                        Sync your events with Google Calendar
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <ConnectionControls
                        type="google"
                        integrations={integrations}
                        onConnect={() => setConnectDialogType('google')}
                        onManage={() => setManageDialogType('google')}
                        onReconnect={() => handleReconnect('google')}
                      />
                    </CardContent>
                  </Card>
                  
                  {/* Outlook Calendar Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center">
                          <span className="text-blue-600 font-bold">O</span>
                        </div>
                        Outlook Calendar
                      </CardTitle>
                      <CardDescription>
                        Sync your events with Outlook Calendar
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <ConnectionControls
                        type="outlook"
                        integrations={integrations}
                        onConnect={() => setConnectDialogType('outlook')}
                        onManage={() => setManageDialogType('outlook')}
                        onReconnect={() => handleReconnect('outlook')}
                      />
                    </CardContent>
                  </Card>
                  
                  {/* iCloud Calendar Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center">
                          <span className="text-blue-600 font-bold">iC</span>
                        </div>
                        iCloud Calendar
                      </CardTitle>
                      <CardDescription>
                        Sync your events with iCloud Calendar
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <ConnectionControls
                        type="icloud"
                        integrations={integrations}
                        onConnect={() => setConnectDialogType('icloud')}
                        onManage={() => setManageDialogType('icloud')}
                      />
                    </CardContent>
                  </Card>

                  {/* iCal Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-purple-100 flex items-center justify-center">
                          <span className="text-purple-600 font-bold">iC</span>
                        </div>
                        iCalendar
                      </CardTitle>
                      <CardDescription>
                        Import events from any iCal feed
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <ConnectionControls
                        type="ical"
                        integrations={integrations}
                        onConnect={() => setConnectDialogType('ical')}
                        onManage={() => setManageDialogType('ical')}
                      />
                    </CardContent>
                  </Card>
                </div>
              </TabsContent>
              
              {/* Video Conferencing Tab */}
              <TabsContent value="video" className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {/* Zoom Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center">
                          <Video className="h-4 w-4 text-blue-600" />
                        </div>
                        Zoom
                      </CardTitle>
                      <CardDescription>
                        Automatically create Zoom meetings for bookings
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <ConnectionControls
                        type="zoom"
                        integrations={integrations}
                        onConnect={() => setShowZoomModal(true)}
                        onManage={() => setManageDialogType('zoom')}
                        onReconnect={() => handleReconnect('zoom')}
                      />
                    </CardContent>
                  </Card>
                  
                  {/* Google Meet Integration Card. Meet has no connection of its
                      own: links are created through the connected Google Calendar,
                      which is what the booking-link form's "Google Meet" meeting
                      type and "Google Meet Auto-Link" toggle rely on. */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-green-100 flex items-center justify-center">
                          <Video className="h-4 w-4 text-green-600" />
                        </div>
                        Google Meet
                      </CardTitle>
                      <CardDescription>
                        Automatically create Google Meet links for bookings
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div
                        className="flex flex-wrap items-center justify-between gap-2"
                        data-testid="integration-card-google-meet"
                        data-state={connectionState(integrations, 'google')}
                      >
                        {connectionState(integrations, 'google') === 'connected' ? (
                          <>
                            <div className="flex items-center">
                              <Check className="mr-2 h-5 w-5 text-green-500" />
                              <span>Ready</span>
                            </div>
                            <Button variant="outline" onClick={() => setManageDialogType('google')}>
                              Manage
                            </Button>
                          </>
                        ) : connectionState(integrations, 'google') === 'reconnect' ? (
                          <>
                            <div className="flex items-center">
                              <AlertTriangle className="mr-2 h-5 w-5 text-amber-500" />
                              <span>Reconnect needed</span>
                            </div>
                            <Button onClick={() => handleReconnect('google')}>
                              Reconnect Google
                            </Button>
                          </>
                        ) : (
                          <>
                            <div className="flex items-center">
                              <X className="mr-2 h-5 w-5 text-red-500" />
                              <span>Not connected</span>
                            </div>
                            <Button onClick={() => setConnectDialogType('google')}>
                              Connect Google
                            </Button>
                          </>
                        )}
                      </div>
                      <p className="mt-2 text-xs text-neutral-500 dark:text-slate-400">
                        {connectionState(integrations, 'google') === 'connected'
                          ? 'Uses your connected Google Calendar. Choose "Google Meet" as the meeting type, or turn on "Google Meet Auto-Link", on a booking link.'
                          : connectionState(integrations, 'google') === 'reconnect'
                            ? 'Works through Google Calendar — reconnect it to keep adding Meet links to your bookings.'
                            : 'Works through Google Calendar — connect it to add Meet links to your bookings.'}
                      </p>
                    </CardContent>
                  </Card>
                  
                  {/* Microsoft Teams Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-purple-100 flex items-center justify-center">
                          <Video className="h-4 w-4 text-purple-600" />
                        </div>
                        Microsoft Teams
                      </CardTitle>
                      <CardDescription>
                        Automatically create Teams meetings for bookings
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            <X className="mr-2 h-5 w-5 text-red-500" />
                            <span>Not connected</span>
                          </div>
                        </div>
                        <Button disabled>
                          Coming Soon
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </div>
              </TabsContent>
              
              {/* Messaging Tab */}
              <TabsContent value="messaging" className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {/* Slack Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-emerald-100 flex items-center justify-center">
                          <MessageCircle className="h-4 w-4 text-emerald-600" />
                        </div>
                        Slack
                      </CardTitle>
                      <CardDescription>
                        Get notifications for new bookings in Slack
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            {slackConnected ? (
                              <>
                                <Check className="mr-2 h-5 w-5 text-green-500" />
                                <span>Connected</span>
                              </>
                            ) : (
                              <>
                                <X className="mr-2 h-5 w-5 text-red-500" />
                                <span>Not connected</span>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="flex gap-2">
                          {slackConnected && (
                            <>
                              <Button variant="outline" size="sm" onClick={handleSlackTest}>Test</Button>
                              <Button variant="destructive" size="sm" onClick={handleSlackDisconnect}>Disconnect</Button>
                            </>
                          )}
                          <Button onClick={() => setShowSlackModal(true)}>
                            {slackConnected ? 'Settings' : 'Connect'}
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                  
                  {/* Microsoft Teams Notifications Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center">
                          <MessageCircle className="h-4 w-4 text-blue-600" />
                        </div>
                        MS Teams Notifications
                      </CardTitle>
                      <CardDescription>
                        Get notifications for new bookings in Teams
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            <X className="mr-2 h-5 w-5 text-red-500" />
                            <span>Not connected</span>
                          </div>
                        </div>
                        <Button disabled>
                          Coming Soon
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                  
                  {/* Discord Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-indigo-100 flex items-center justify-center">
                          <MessageCircle className="h-4 w-4 text-indigo-600" />
                        </div>
                        Discord
                      </CardTitle>
                      <CardDescription>
                        Get notifications for new bookings in Discord
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            <X className="mr-2 h-5 w-5 text-red-500" />
                            <span>Not connected</span>
                          </div>
                        </div>
                        <Button disabled>
                          Coming Soon
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </div>
              </TabsContent>
              
              {/* CRM & Payments Tab */}
              <TabsContent value="crm" className="space-y-4">
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {/* Salesforce Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center">
                          <Plug className="h-4 w-4 text-blue-600" />
                        </div>
                        Salesforce
                      </CardTitle>
                      <CardDescription>
                        Sync contacts and create leads from bookings
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            <X className="mr-2 h-5 w-5 text-red-500" />
                            <span>Not connected</span>
                          </div>
                        </div>
                        <Button onClick={() => setShowSalesforceModal(true)}>
                          Connect
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                  
                  {/* HubSpot Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-orange-100 flex items-center justify-center">
                          <Plug className="h-4 w-4 text-orange-600" />
                        </div>
                        HubSpot
                      </CardTitle>
                      <CardDescription>
                        Sync contacts and bookings with HubSpot CRM
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            <X className="mr-2 h-5 w-5 text-red-500" />
                            <span>Not connected</span>
                          </div>
                        </div>
                        <Button disabled>
                          Coming Soon
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                  
                  {/* Zapier Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-orange-100 flex items-center justify-center">
                          <Zap className="h-4 w-4 text-orange-600" />
                        </div>
                        Zapier
                      </CardTitle>
                      <CardDescription>
                        Connect your calendar with 5,000+ apps
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          {Array.isArray(calendarIntegrations) && calendarIntegrations.some(i => i.type === 'zapier' && i.isConnected) ? (
                            <div className="flex items-center">
                              <Check className="mr-2 h-5 w-5 text-green-500" />
                              <span>Connected</span>
                            </div>
                          ) : (
                            <div className="flex items-center">
                              <X className="mr-2 h-5 w-5 text-red-500" />
                              <span>Not connected</span>
                            </div>
                          )}
                        </div>
                        <Button 
                          onClick={() => setShowZapierModal(true)}
                          variant={Array.isArray(calendarIntegrations) && calendarIntegrations.some(i => i.type === 'zapier' && i.isConnected) ? "outline" : "default"}
                        >
                          {Array.isArray(calendarIntegrations) && calendarIntegrations.some(i => i.type === 'zapier' && i.isConnected) ? 'Manage' : 'Connect'}
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                  
                  {/* Stripe Integration Card */}
                  <Card>
                    <CardHeader className="pb-3">
                      <CardTitle className="flex items-center">
                        <div className="mr-2 h-8 w-8 rounded-full bg-purple-100 flex items-center justify-center">
                          <CreditCard className="h-4 w-4 text-purple-600" />
                        </div>
                        Stripe
                      </CardTitle>
                      <CardDescription>
                        Accept payments for paid appointments
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="flex items-center">
                            <X className="mr-2 h-5 w-5 text-red-500" />
                            <span>Not connected</span>
                          </div>
                        </div>
                        <Button onClick={() => setShowStripeModal(true)}>
                          Connect
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                </div>
              </TabsContent>
            </Tabs>
          </div>

          {/* Integration Settings Section */}
          <div className="mt-8 mb-6">
            <h2 className="text-xl font-semibold mb-4 text-neutral-900 dark:text-white">Integration Settings</h2>
            
            <Card>
              <CardHeader>
                <CardTitle>Default Behavior</CardTitle>
                <CardDescription>
                  Configure how integrations work by default
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label>Auto-create video meetings</Label>
                    <p className="text-sm text-neutral-500 dark:text-slate-400">
                      Automatically create a video meeting link for each new booking
                    </p>
                  </div>
                  <Switch />
                </div>
                
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label>Send notifications</Label>
                    <p className="text-sm text-neutral-500 dark:text-slate-400">
                      Send notifications to connected messaging platforms
                    </p>
                  </div>
                  <Switch defaultChecked />
                </div>
                
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label>Two-way sync</Label>
                    <p className="text-sm text-neutral-500 dark:text-slate-400">
                      Changes made in external calendars will sync back
                    </p>
                  </div>
                  <Switch defaultChecked />
                </div>
              </CardContent>
            </Card>
          </div>
        </main>
      </div>
      
      {/* Manage a connected integration */}
      {manageDialogType && (
        <CalendarManageDialog
          type={manageDialogType}
          open={Boolean(manageDialogType)}
          onOpenChange={(open) => {
            if (!open) setManageDialogType(null);
          }}
          onConnectAnother={() => {
            const type = manageDialogType;
            setManageDialogType(null);
            if (type === 'zoom') {
              setShowZoomModal(true);
            } else {
              setConnectDialogType(type);
            }
          }}
        />
      )}

      {/* Calendar Connect Dialogs */}
      {connectDialogType && (
        <CalendarConnect
          calendarType={connectDialogType}
          open={Boolean(connectDialogType)}
          onOpenChange={(open) => {
            if (!open) setConnectDialogType(null);
          }}
        />
      )}
      
      {/* Zoom Integration Modal */}
      <Dialog open={showZoomModal} onOpenChange={(open) => {
        if (!isConnectingZoom) {
          setShowZoomModal(open);
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect Zoom</DialogTitle>
            <DialogDescription>
              Sign in with your Zoom account to enable automatic meeting creation for your bookings.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <p className="text-sm text-muted-foreground">
              You'll be redirected to Zoom to sign in and authorize SmartScheduler to create meetings on your behalf.
            </p>
          </div>
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => setShowZoomModal(false)}
              disabled={isConnectingZoom}
            >
              Cancel
            </Button>
            <Button 
              onClick={handleZoomConnect}
              disabled={isConnectingZoom}
            >
              {isConnectingZoom ? (
                <>
                  <div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-slate-200 border-t-slate-800"></div>
                  Connecting...
                </>
              ) : (
                <>
                  <Video className="mr-2 h-4 w-4" />
                  Sign in with Zoom
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* Slack Integration Modal */}
      <Dialog open={showSlackModal} onOpenChange={setShowSlackModal}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{slackConnected ? 'Slack Settings' : 'Connect Slack'}</DialogTitle>
            <DialogDescription>
              Configure your Slack webhook to receive booking notifications.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="slack-webhook">Webhook URL *</Label>
              <Input
                id="slack-webhook"
                placeholder="https://hooks.slack.com/services/..."
                value={slackWebhookUrl}
                onChange={(e) => setSlackWebhookUrl(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Create an Incoming Webhook in your Slack workspace settings
              </p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="slack-channel">Channel Name (optional)</Label>
              <Input
                id="slack-channel"
                placeholder="#bookings"
                value={slackChannelName}
                onChange={(e) => setSlackChannelName(e.target.value)}
              />
            </div>
            <div className="space-y-3">
              <Label>Notification Preferences</Label>
              <div className="flex items-center justify-between">
                <span className="text-sm">New bookings</span>
                <Switch checked={slackNotifyBooking} onCheckedChange={setSlackNotifyBooking} />
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm">Cancellations</span>
                <Switch checked={slackNotifyCancellation} onCheckedChange={setSlackNotifyCancellation} />
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm">Reschedules</span>
                <Switch checked={slackNotifyReschedule} onCheckedChange={setSlackNotifyReschedule} />
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm">No-shows</span>
                <Switch checked={slackNotifyNoShow} onCheckedChange={setSlackNotifyNoShow} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowSlackModal(false)}>Cancel</Button>
            <Button onClick={handleSlackConnect} disabled={slackLoading || !slackWebhookUrl}>
              {slackLoading ? 'Saving...' : slackConnected ? 'Save Settings' : 'Connect'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* Salesforce Integration Modal */}
      <Dialog open={showSalesforceModal} onOpenChange={setShowSalesforceModal}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect Salesforce</DialogTitle>
            <DialogDescription>
              Enter your Salesforce API credentials to sync contacts.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="salesforce-client-id">Client ID</Label>
              <Input
                id="salesforce-client-id"
                placeholder="Enter your Salesforce Client ID"
                value={salesforceClientId}
                onChange={(e) => setSalesforceClientId(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="salesforce-client-secret">Client Secret</Label>
              <Input
                id="salesforce-client-secret"
                type="password"
                placeholder="Enter your Salesforce Client Secret"
                value={salesforceClientSecret}
                onChange={(e) => setSalesforceClientSecret(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowSalesforceModal(false)}>Cancel</Button>
            <Button onClick={handleSalesforceConnect}>Connect</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* Zapier Integration Modal */}
      <Dialog open={showZapierModal} onOpenChange={setShowZapierModal}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect Zapier</DialogTitle>
            <DialogDescription>
              Connect your calendar with thousands of apps through Zapier.
            </DialogDescription>
          </DialogHeader>
          {zapierApiKey ? (
            <div className="grid gap-4 py-4">
              <div className="rounded-lg bg-slate-50 dark:bg-slate-900 p-4 border border-slate-200 dark:border-slate-800">
                <h3 className="font-medium mb-2 text-slate-900 dark:text-slate-100">Your Zapier API Key</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
                  Use this API key to authenticate with Zapier. Keep this key secret!
                </p>
                <div className="flex items-center justify-between bg-white dark:bg-slate-800 rounded border border-slate-200 dark:border-slate-700 px-3 py-2">
                  <code className="text-sm font-mono text-slate-900 dark:text-slate-100">{zapierApiKey}</code>
                  <Button 
                    variant="ghost" 
                    size="sm"
                    onClick={() => {
                      navigator.clipboard.writeText(zapierApiKey);
                      toast({
                        title: "Copied!",
                        description: "API key copied to clipboard",
                      });
                    }}
                  >
                    Copy
                  </Button>
                </div>
              </div>
              
              <div className="grid gap-2">
                <Label htmlFor="zapier-webhook">Webhook URL (Optional)</Label>
                <Input
                  id="zapier-webhook"
                  placeholder="https://hooks.zapier.com/hooks/catch/..."
                  onChange={(e) => {
                    // Would update the webhook URL in a real implementation
                  }}
                />
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Add a webhook URL to receive events from Zapier
                </p>
              </div>
            </div>
          ) : (
            <div className="grid gap-4 py-4">
              <div className="grid gap-2">
                <Label htmlFor="zapier-name">Integration Name</Label>
                <Input
                  id="zapier-name"
                  placeholder="My Zapier Integration"
                  value={zapierIntegrationName}
                  onChange={(e) => setZapierIntegrationName(e.target.value)}
                />
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  Give this integration a name to identify it in your account
                </p>
              </div>
            </div>
          )}
          <DialogFooter>
            {zapierApiKey ? (
              <>
                <Button variant="outline" onClick={() => {
                  setZapierApiKey('');
                  setShowZapierModal(false);
                }}>
                  Close
                </Button>
                <Button variant="default" onClick={() => {
                  // Would save webhook URL in a real implementation
                  setZapierApiKey('');
                  setShowZapierModal(false);
                  toast({
                    title: "Success",
                    description: "Zapier webhook URL updated",
                  });
                }}>
                  Save Settings
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => setShowZapierModal(false)}>
                  Cancel
                </Button>
                <Button 
                  onClick={handleZapierConnect} 
                  disabled={isConnectingZapier}
                >
                  {isConnectingZapier ? 'Connecting...' : 'Connect to Zapier'}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* Stripe Integration Modal */}
      <Dialog open={showStripeModal} onOpenChange={setShowStripeModal}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Connect Stripe</DialogTitle>
            <DialogDescription>
              Enter your Stripe API keys to enable payments.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="stripe-publishable-key">Publishable Key</Label>
              <Input
                id="stripe-publishable-key"
                placeholder="pk_test_..."
                value={stripePublishableKey}
                onChange={(e) => setStripePublishableKey(e.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="stripe-secret-key">Secret Key</Label>
              <Input
                id="stripe-secret-key"
                type="password"
                placeholder="sk_test_..."
                value={stripeSecretKey}
                onChange={(e) => setStripeSecretKey(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowStripeModal(false)}>Cancel</Button>
            <Button onClick={handleStripeConnect}>Connect</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}