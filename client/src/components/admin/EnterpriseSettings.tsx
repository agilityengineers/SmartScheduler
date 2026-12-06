import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Building, Clock, Globe, Key, Loader2 } from 'lucide-react';
import { useUser } from '@/context/UserContext';
import { useToast } from '@/hooks/use-toast';
import { apiRequest, queryClient } from '@/lib/queryClient';
import { fetchJsonOrThrow } from '@/lib/loadState';
import { chooseOrganization, withOrganization } from '@/lib/enterpriseScope';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ErrorState } from '@/components/ui/error-state';
import CustomBookingDomainsSection from '@/components/settings/CustomBookingDomains';

/**
 * Admin > Enterprise.
 *
 * Every setting here belongs to an organization, and a platform administrator
 * usually belongs to none. This screen used to ask the server for "my
 * organization's" settings, get 400 "No organization" back three times, and
 * show "No domains configured" as if the answer had been an empty list. Now it
 * says which organization it is managing (asking when it cannot tell) and
 * every card shows a failed request as a failure.
 */

interface OrganizationSummary {
  id: number;
  name: string;
}

interface SectionProps {
  organizationId: number;
}

/** Loading / failed / empty wrapper shared by the cards below. */
function SectionBody<T>({
  query, what, empty, children,
}: {
  query: { isLoading: boolean; isError: boolean; isFetching: boolean; error: unknown; data: T[] | undefined; refetch: () => unknown };
  what: string;
  empty: string;
  children: (rows: T[]) => React.ReactNode;
}) {
  if (query.isError) {
    return (
      <ErrorState compact what={what} error={query.error} onRetry={() => query.refetch()} isRetrying={query.isFetching} />
    );
  }
  if (query.isLoading) {
    return <p className="text-sm text-muted-foreground">Loading...</p>;
  }
  const rows = query.data ?? [];
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return <>{children(rows)}</>;
}

function useFailureToast() {
  const { toast } = useToast();
  return (title: string) => (error: Error) =>
    toast({ title, description: error.message, variant: 'destructive' });
}

function DomainControlSection({ organizationId }: SectionProps) {
  const [newDomain, setNewDomain] = useState('');
  const failed = useFailureToast();
  const key = ['/api/domain-controls', organizationId];
  const url = (path = '') => withOrganization(`/api/domain-controls${path}`, organizationId);
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });

  const domains = useQuery<any[]>({ queryKey: key, queryFn: () => fetchJsonOrThrow<any[]>(url()) });

  const add = useMutation({
    mutationFn: (domain: string) => apiRequest('POST', url(), { domain, autoJoin: false }),
    onSuccess: () => { setNewDomain(''); refresh(); },
    onError: failed("Couldn't add the domain"),
  });
  const verify = useMutation({
    mutationFn: (id: number) => apiRequest('POST', url(`/${id}/verify`)),
    onSuccess: refresh,
    onError: failed("Couldn't verify the domain"),
  });
  const remove = useMutation({
    mutationFn: (id: number) => apiRequest('DELETE', url(`/${id}`)),
    onSuccess: refresh,
    onError: failed("Couldn't remove the domain"),
  });

  return (
    <div className="space-y-3" data-testid="domain-controls">
      <div className="flex gap-2">
        <Input
          placeholder="e.g., acme.com"
          value={newDomain}
          onChange={e => setNewDomain(e.target.value)}
          className="flex-1"
        />
        <Button size="sm" disabled={!newDomain.trim() || add.isPending} onClick={() => add.mutate(newDomain.trim())}>
          {add.isPending ? 'Adding...' : 'Add'}
        </Button>
      </div>
      <SectionBody query={domains} what="the domain list" empty="No domains configured.">
        {rows => rows.map((d: any) => (
          <div key={d.id} className="flex items-center justify-between p-2 border rounded text-sm">
            <div>
              <span className="font-medium">{d.domain}</span>
              <span className={`ml-2 text-xs px-1.5 py-0.5 rounded ${d.isVerified ? 'bg-green-100 text-green-700' : 'bg-yellow-100 text-yellow-700'}`}>
                {d.isVerified ? 'Verified' : 'Pending'}
              </span>
              {d.autoJoin && <span className="ml-1 text-xs text-muted-foreground">(auto-join)</span>}
            </div>
            <div className="flex gap-1">
              {!d.isVerified && (
                <Button size="sm" variant="outline" disabled={verify.isPending} onClick={() => verify.mutate(d.id)}>Verify</Button>
              )}
              <Button size="sm" variant="ghost" className="text-red-500" disabled={remove.isPending} onClick={() => remove.mutate(d.id)}>Remove</Button>
            </div>
          </div>
        ))}
      </SectionBody>
    </div>
  );
}

function DataRetentionSection({ organizationId }: SectionProps) {
  const [entityType, setEntityType] = useState('bookings');
  const [days, setDays] = useState(90);
  const failed = useFailureToast();
  const key = ['/api/data-retention', organizationId];
  const url = (path = '') => withOrganization(`/api/data-retention${path}`, organizationId);
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });

  const policies = useQuery<any[]>({ queryKey: key, queryFn: () => fetchJsonOrThrow<any[]>(url()) });

  const add = useMutation({
    mutationFn: () => apiRequest('POST', url(), { entityType, retentionDays: days }),
    onSuccess: refresh,
    onError: failed("Couldn't add the retention policy"),
  });
  const remove = useMutation({
    mutationFn: (id: number) => apiRequest('DELETE', url(`/${id}`)),
    onSuccess: refresh,
    onError: failed("Couldn't delete the retention policy"),
  });
  const run = useMutation({
    mutationFn: (id: number) => apiRequest('POST', url(`/${id}/run`), { dryRun: false }),
    onSuccess: refresh,
    onError: failed("Couldn't run the retention policy"),
  });

  return (
    <div className="space-y-3" data-testid="data-retention">
      <div className="flex gap-2 items-end">
        <div className="flex-1">
          <label className="text-xs text-muted-foreground">Entity Type</label>
          <select className="w-full text-sm border rounded px-2 py-1.5" value={entityType} onChange={e => setEntityType(e.target.value)}>
            <option value="bookings">Bookings</option>
            <option value="audit_logs">Audit Logs</option>
            <option value="events">Events</option>
            <option value="workflow_executions">Workflow Executions</option>
            <option value="webhook_logs">Webhook Logs</option>
          </select>
        </div>
        <div className="w-24">
          <label className="text-xs text-muted-foreground">Days</label>
          <Input type="number" min={1} value={days} onChange={e => setDays(parseInt(e.target.value) || 90)} />
        </div>
        <Button size="sm" disabled={add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? 'Adding...' : 'Add'}
        </Button>
      </div>
      <SectionBody query={policies} what="the retention policies" empty="No retention policies configured.">
        {rows => rows.map((p: any) => (
          <div key={p.id} className="flex items-center justify-between p-2 border rounded text-sm">
            <div>
              <span className="font-medium">{p.entityType}</span>
              <span className="text-muted-foreground ml-2">{p.retentionDays} days</span>
              {p.lastRunAt && <span className="text-xs text-muted-foreground ml-2">Last run: {new Date(p.lastRunAt).toLocaleDateString()}</span>}
              <span className="text-xs text-muted-foreground ml-2">Deleted: {p.deletedCount || 0}</span>
            </div>
            <div className="flex gap-1">
              <Button size="sm" variant="outline" disabled={run.isPending} onClick={() => run.mutate(p.id)}>Run</Button>
              <Button size="sm" variant="ghost" className="text-red-500" disabled={remove.isPending} onClick={() => remove.mutate(p.id)}>Delete</Button>
            </div>
          </div>
        ))}
      </SectionBody>
    </div>
  );
}

function ScimSection({ organizationId }: SectionProps) {
  // Shown once, straight after the token is created; the server masks it afterwards.
  const [fullToken, setFullToken] = useState('');
  const failed = useFailureToast();
  const key = ['/api/scim/config', organizationId];

  const config = useQuery<any | null>({
    queryKey: key,
    queryFn: async () => {
      const res = await fetch(`/api/scim/config/${organizationId}`, { credentials: 'include' });
      // 404 is the ordinary "not set up yet" answer, not a failure.
      if (res.status === 404) return null;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.message || `Request failed (${res.status})`);
      }
      return res.json();
    },
  });

  const enable = useMutation({
    mutationFn: async () => (await apiRequest('POST', '/api/scim/config', { organizationId })).json(),
    onSuccess: (created: any) => {
      setFullToken(created.bearerToken);
      queryClient.invalidateQueries({ queryKey: key });
    },
    onError: failed("Couldn't enable SCIM"),
  });
  const disable = useMutation({
    mutationFn: (id: number) => apiRequest('DELETE', withOrganization(`/api/scim/config/${id}`, organizationId)),
    onSuccess: () => {
      setFullToken('');
      queryClient.invalidateQueries({ queryKey: key });
    },
    onError: failed("Couldn't disable SCIM"),
  });

  if (config.isError) {
    return (
      <ErrorState compact what="the SCIM configuration" error={config.error} onRetry={() => config.refetch()} isRetrying={config.isFetching} />
    );
  }
  if (config.isLoading) return <p className="text-sm text-muted-foreground">Loading...</p>;

  if (!config.data) {
    return (
      <div data-testid="scim-config">
        <p className="text-sm text-muted-foreground mb-2">
          SCIM provisioning is not configured. Enable it to auto-sync users from your identity provider.
        </p>
        <Button size="sm" disabled={enable.isPending} onClick={() => enable.mutate()}>
          {enable.isPending ? 'Enabling...' : 'Enable SCIM'}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="scim-config">
      <div className="p-2 border rounded text-sm">
        <p className="font-medium">SCIM Endpoint</p>
        <code className="text-xs text-muted-foreground break-all">{window.location.origin}/api/scim/v2</code>
      </div>
      <div className="p-2 border rounded text-sm">
        <p className="font-medium">Bearer Token</p>
        <code className="text-xs text-muted-foreground break-all">{fullToken || config.data.bearerToken}</code>
        {fullToken && (
          <p className="text-xs text-amber-600 mt-1">Copy this token now. It is not shown in full again.</p>
        )}
      </div>
      {config.data.provisionedCount > 0 && (
        <p className="text-xs text-muted-foreground">Provisioned users: {config.data.provisionedCount}</p>
      )}
      <Button size="sm" variant="destructive" disabled={disable.isPending} onClick={() => disable.mutate(config.data.id)}>
        Disable SCIM
      </Button>
    </div>
  );
}

export default function EnterpriseSettings() {
  const { user } = useUser();
  const [picked, setPicked] = useState<number | null>(null);

  const organizationsQuery = useQuery<OrganizationSummary[]>({
    queryKey: ['/api/organizations'],
    queryFn: () => fetchJsonOrThrow<OrganizationSummary[]>('/api/organizations'),
  });
  const organizations = organizationsQuery.data ?? [];
  const organizationId = chooseOrganization(user?.organizationId, organizations, picked);

  const heading = (
    <div className="flex justify-between items-center">
      <h2 className="text-xl font-semibold text-neutral-900 dark:text-white">Enterprise Settings</h2>
    </div>
  );

  if (organizationsQuery.isError) {
    return (
      <>
        {heading}
        <ErrorState
          what="your organizations"
          error={organizationsQuery.error}
          onRetry={() => organizationsQuery.refetch()}
          isRetrying={organizationsQuery.isFetching}
        />
      </>
    );
  }

  if (organizationsQuery.isLoading) {
    return (
      <>
        {heading}
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </>
    );
  }

  if (organizations.length === 0) {
    return (
      <>
        {heading}
        <Card className="dark:bg-slate-800 dark:border-slate-700" data-testid="enterprise-no-organizations">
          <CardContent className="p-6 text-sm text-muted-foreground">
            <p className="font-medium text-neutral-800 dark:text-slate-100 mb-1">No organizations yet</p>
            Enterprise settings (domain control, custom booking domains, data retention and SCIM) belong to an
            organization. Create one on the Organizations tab, then come back here to manage it.
          </CardContent>
        </Card>
      </>
    );
  }

  return (
    <>
      {heading}

      <div className="flex flex-wrap items-center gap-3" data-testid="enterprise-organization">
        <Building className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <span className="text-sm text-muted-foreground" id="enterprise-organization-label">Managing settings for</span>
        <Select
          value={organizationId === null ? undefined : String(organizationId)}
          onValueChange={value => setPicked(Number(value))}
        >
          <SelectTrigger className="w-64" aria-labelledby="enterprise-organization-label" data-testid="enterprise-organization-picker">
            <SelectValue placeholder="Choose an organization" />
          </SelectTrigger>
          <SelectContent>
            {organizations.map(o => (
              <SelectItem key={o.id} value={String(o.id)}>{o.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {organizationId === null ? (
        <Card className="dark:bg-slate-800 dark:border-slate-700" data-testid="enterprise-choose-organization">
          <CardContent className="p-6 text-sm text-muted-foreground">
            <p className="font-medium text-neutral-800 dark:text-slate-100 mb-1">Choose an organization</p>
            Your administrator account isn't a member of an organization, so there is no default to show.
            Pick the organization whose enterprise settings you want to manage.
          </CardContent>
        </Card>
      ) : (
        // Keyed by organization so nothing typed for one carries over to the next.
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6" key={organizationId}>
          <Card className="dark:bg-slate-800 dark:border-slate-700">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Globe className="h-5 w-5" />
                Domain Control
              </CardTitle>
              <CardDescription>Restrict sign-ups to approved email domains</CardDescription>
            </CardHeader>
            <CardContent>
              <DomainControlSection organizationId={organizationId} />
            </CardContent>
          </Card>

          <CustomBookingDomainsSection organizationId={organizationId} />

          <Card className="dark:bg-slate-800 dark:border-slate-700">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Clock className="h-5 w-5" />
                Data Retention
              </CardTitle>
              <CardDescription>Automatically delete old data per policy</CardDescription>
            </CardHeader>
            <CardContent>
              <DataRetentionSection organizationId={organizationId} />
            </CardContent>
          </Card>

          <Card className="dark:bg-slate-800 dark:border-slate-700">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Key className="h-5 w-5" />
                SCIM Provisioning
              </CardTitle>
              <CardDescription>Auto-sync users from identity providers</CardDescription>
            </CardHeader>
            <CardContent>
              <ScimSection organizationId={organizationId} />
            </CardContent>
          </Card>
        </div>
      )}
    </>
  );
}
