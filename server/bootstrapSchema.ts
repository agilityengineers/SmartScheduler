// GENERATED FILE — do not edit by hand.
//
// Every table in shared/schema.ts, as the SQL that createTables() in initDB.ts
// runs on an empty database. After changing shared/schema.ts, regenerate with:
//
//   tsx server/scripts/generateBootstrapSchema.ts
//
// CI runs the same command with --check and fails if this file is stale.

export const BOOTSTRAP_TABLE_COUNT = 42;

export const BOOTSTRAP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS "appointments" (
	"id" serial PRIMARY KEY NOT NULL,
	"external_id" text,
	"source" text DEFAULT 'internal' NOT NULL,
	"type" text DEFAULT 'initial_consultation' NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"scheduled_at" timestamp NOT NULL,
	"duration" integer DEFAULT 30 NOT NULL,
	"timezone" text DEFAULT 'UTC',
	"client_external_id" text,
	"client_email" text NOT NULL,
	"client_name" text NOT NULL,
	"client_phone" text,
	"host_user_id" integer,
	"host_external_id" text,
	"host_email" text,
	"host_name" text,
	"host_role" text DEFAULT 'advisor',
	"location" text,
	"meeting_url" text,
	"notes" text,
	"metadata" jsonb DEFAULT '{}'::jsonb,
	"organization_id" integer,
	"team_id" integer,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	"completed_at" timestamp,
	"cancelled_at" timestamp
);

CREATE TABLE IF NOT EXISTS "audit_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"organization_id" integer,
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" integer,
	"details" jsonb DEFAULT '{}'::jsonb,
	"ip_address" text,
	"user_agent" text,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "auto_login_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"user_id" integer NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"expires_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	"revoked_at" timestamp,
	"last_used_at" timestamp,
	"use_count" integer DEFAULT 0,
	"label" text,
	CONSTRAINT "auto_login_tokens_token_unique" UNIQUE("token")
);

CREATE TABLE IF NOT EXISTS "availability_schedules" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false,
	"timezone" text DEFAULT 'UTC',
	"rules" jsonb DEFAULT '[]'::jsonb,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "booking_links" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"team_id" integer,
	"is_team_booking" boolean DEFAULT false,
	"team_member_ids" jsonb DEFAULT '[]'::jsonb,
	"assignment_method" text DEFAULT 'round-robin',
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"duration" integer NOT NULL,
	"availability" jsonb DEFAULT '{"window":30,"days":["1","2","3","4","5"],"hours":{"start":"09:00","end":"17:00"}}'::jsonb,
	"meeting_type" text DEFAULT 'in-person',
	"location" text,
	"meeting_url" text,
	"buffer_before" integer DEFAULT 0,
	"buffer_after" integer DEFAULT 0,
	"max_bookings_per_day" integer DEFAULT 0,
	"lead_time" integer DEFAULT 60,
	"start_time_increment" integer DEFAULT 30,
	"is_hidden" boolean DEFAULT false,
	"availability_schedule_id" integer,
	"brand_logo" text,
	"brand_color" text,
	"remove_branding" boolean DEFAULT false,
	"redirect_url" text,
	"confirmation_message" text,
	"confirmation_cta" jsonb,
	"is_one_off" boolean DEFAULT false,
	"is_expired" boolean DEFAULT false,
	"require_payment" boolean DEFAULT false,
	"price" integer,
	"currency" text DEFAULT 'usd',
	"auto_create_meet_link" boolean DEFAULT false,
	"team_member_weights" jsonb DEFAULT '{}'::jsonb,
	"max_bookings_per_week" integer DEFAULT 0,
	"max_bookings_per_month" integer DEFAULT 0,
	"is_collective" boolean DEFAULT false,
	"collective_member_ids" jsonb DEFAULT '[]'::jsonb,
	"rotating_member_ids" jsonb DEFAULT '[]'::jsonb,
	"is_managed_template" boolean DEFAULT false,
	"managed_template_id" integer,
	"locked_fields" jsonb DEFAULT '[]'::jsonb,
	"requires_confirmation" boolean DEFAULT false,
	"max_seats" integer DEFAULT 0,
	"allow_recurring" boolean DEFAULT false,
	"recurring_options" jsonb DEFAULT '{"maxOccurrences":12,"frequencies":["weekly"]}'::jsonb,
	"round_robin_groups" jsonb DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS "bookings" (
	"id" serial PRIMARY KEY NOT NULL,
	"booking_link_id" integer NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"start_time" timestamp NOT NULL,
	"end_time" timestamp NOT NULL,
	"notes" text,
	"status" text DEFAULT 'confirmed',
	"event_id" integer,
	"assigned_user_id" integer,
	"custom_answers" jsonb DEFAULT '[]'::jsonb,
	"no_show_marked_at" timestamp,
	"no_show_marked_by" integer,
	"reconfirmation_sent_at" timestamp,
	"reconfirmation_status" text,
	"reconfirmation_token" text,
	"collective_attendee_ids" jsonb DEFAULT '[]'::jsonb,
	"payment_status" text,
	"payment_intent_id" text,
	"payment_amount" integer,
	"payment_currency" text,
	"meeting_url" text,
	"confirmation_token" text,
	"confirmed_at" timestamp,
	"declined_at" timestamp,
	"decline_reason" text,
	"recurring_group_id" text,
	"recurring_frequency" text,
	"recurring_count" integer,
	"recurring_index" integer,
	"external_id" text,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "calendar_integrations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"type" text NOT NULL,
	"name" text,
	"access_token" text,
	"refresh_token" text,
	"expires_at" timestamp,
	"calendar_id" text,
	"last_synced" timestamp,
	"is_connected" boolean DEFAULT false,
	"is_primary" boolean DEFAULT false,
	"webhook_url" text,
	"api_key" text,
	"metadata" jsonb,
	"settings" jsonb,
	"status" text,
	"scope" text,
	"error" text
);

CREATE TABLE IF NOT EXISTS "organizations" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"stripe_customer_id" text,
	"trial_ends_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	CONSTRAINT "organizations_stripe_customer_id_unique" UNIQUE("stripe_customer_id")
);

CREATE TABLE IF NOT EXISTS "custom_booking_domains" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"domain" text NOT NULL,
	"is_verified" boolean DEFAULT false,
	"verification_method" text DEFAULT 'cname',
	"verification_token" text,
	"ssl_status" text DEFAULT 'pending',
	"is_active" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now(),
	"verified_at" timestamp,
	CONSTRAINT "custom_booking_domains_domain_unique" UNIQUE("domain")
);

CREATE TABLE IF NOT EXISTS "custom_questions" (
	"id" serial PRIMARY KEY NOT NULL,
	"booking_link_id" integer NOT NULL,
	"label" text NOT NULL,
	"type" text NOT NULL,
	"required" boolean DEFAULT false,
	"options" jsonb DEFAULT '[]'::jsonb,
	"order_index" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "data_retention_policies" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"entity_type" text NOT NULL,
	"retention_days" integer NOT NULL,
	"is_active" boolean DEFAULT true,
	"last_run_at" timestamp,
	"deleted_count" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "date_overrides" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"override_date" text NOT NULL,
	"is_available" boolean DEFAULT true,
	"start_time" text,
	"end_time" text,
	"label" text,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "domain_controls" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"domain" text NOT NULL,
	"is_verified" boolean DEFAULT false,
	"verification_token" text,
	"auto_join" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "events" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"start_time" timestamp NOT NULL,
	"end_time" timestamp NOT NULL,
	"location" text,
	"meeting_url" text,
	"is_all_day" boolean DEFAULT false,
	"external_id" text,
	"calendar_type" text,
	"calendar_integration_id" integer,
	"attendees" jsonb DEFAULT '[]'::jsonb,
	"reminders" jsonb DEFAULT '[]'::jsonb,
	"timezone" text,
	"recurrence" text,
	"status" text,
	"visibility" text
);

CREATE TABLE IF NOT EXISTS "invoices" (
	"id" serial PRIMARY KEY NOT NULL,
	"stripe_invoice_id" text NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"subscription_id" integer,
	"status" text NOT NULL,
	"amount_due" real NOT NULL,
	"amount_paid" real,
	"amount_remaining" real,
	"currency" text DEFAULT 'usd' NOT NULL,
	"invoice_number" text,
	"invoice_date" date NOT NULL,
	"due_date" date,
	"pdf_url" text,
	"hosted_invoice_url" text,
	"organization_id" integer,
	"team_id" integer,
	"user_id" integer,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "invoices_stripe_invoice_id_unique" UNIQUE("stripe_invoice_id")
);

CREATE TABLE IF NOT EXISTS "meeting_poll_options" (
	"id" serial PRIMARY KEY NOT NULL,
	"poll_id" integer NOT NULL,
	"start_time" timestamp NOT NULL,
	"end_time" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "meeting_poll_votes" (
	"id" serial PRIMARY KEY NOT NULL,
	"poll_id" integer NOT NULL,
	"option_id" integer NOT NULL,
	"voter_name" text NOT NULL,
	"voter_email" text NOT NULL,
	"vote" text DEFAULT 'yes' NOT NULL,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "meeting_polls" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"slug" text NOT NULL,
	"duration" integer NOT NULL,
	"location" text,
	"meeting_url" text,
	"status" text DEFAULT 'open',
	"deadline" timestamp,
	"selected_option_id" integer,
	"timezone" text DEFAULT 'UTC',
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	CONSTRAINT "meeting_polls_slug_unique" UNIQUE("slug")
);

CREATE TABLE IF NOT EXISTS "out_of_office" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"start_date" text NOT NULL,
	"end_date" text NOT NULL,
	"reason" text,
	"redirect_to_user_id" integer,
	"redirect_to_booking_link_slug" text,
	"message" text,
	"is_active" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"user_id" integer NOT NULL,
	"email" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now(),
	"consumed" boolean DEFAULT false,
	CONSTRAINT "password_reset_tokens_token_unique" UNIQUE("token")
);

CREATE TABLE IF NOT EXISTS "payment_methods" (
	"id" serial PRIMARY KEY NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"stripe_payment_method_id" text NOT NULL,
	"type" text NOT NULL,
	"is_default" boolean DEFAULT false,
	"last4" text,
	"brand" text,
	"expiry_month" integer,
	"expiry_year" integer,
	"organization_id" integer,
	"team_id" integer,
	"user_id" integer,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	CONSTRAINT "payment_methods_stripe_payment_method_id_unique" UNIQUE("stripe_payment_method_id")
);

CREATE TABLE IF NOT EXISTS "rate_limit_hits" (
	"key" text PRIMARY KEY NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	"reset_at" timestamp with time zone NOT NULL
);

CREATE TABLE IF NOT EXISTS "routing_form_questions" (
	"id" serial PRIMARY KEY NOT NULL,
	"routing_form_id" integer NOT NULL,
	"label" text NOT NULL,
	"type" text NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb,
	"is_required" boolean DEFAULT true,
	"order_index" integer DEFAULT 0
);

CREATE TABLE IF NOT EXISTS "routing_form_rules" (
	"id" serial PRIMARY KEY NOT NULL,
	"routing_form_id" integer NOT NULL,
	"question_id" integer NOT NULL,
	"operator" text NOT NULL,
	"value" text NOT NULL,
	"action" text NOT NULL,
	"target_booking_link_id" integer,
	"target_url" text,
	"target_message" text,
	"priority" integer DEFAULT 0,
	"is_active" boolean DEFAULT true
);

CREATE TABLE IF NOT EXISTS "routing_form_submissions" (
	"id" serial PRIMARY KEY NOT NULL,
	"routing_form_id" integer NOT NULL,
	"answers" jsonb DEFAULT '{}'::jsonb,
	"routed_to" text,
	"routed_booking_link_id" integer,
	"submitter_email" text,
	"submitter_name" text,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "routing_forms" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"title" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"is_active" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	CONSTRAINT "routing_forms_slug_unique" UNIQUE("slug")
);

CREATE TABLE IF NOT EXISTS "scheduled_reminders" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" integer NOT NULL,
	"minutes_before" integer NOT NULL,
	"fire_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_reminders_event_id_minutes_before_key" UNIQUE("event_id","minutes_before")
);

CREATE TABLE IF NOT EXISTS "scim_configs" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"bearer_token" text NOT NULL,
	"is_active" boolean DEFAULT true,
	"base_url" text,
	"last_sync_at" timestamp,
	"provisioned_count" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "session" (
	"sid" varchar PRIMARY KEY NOT NULL,
	"sess" json NOT NULL,
	"expire" timestamp (6) NOT NULL
);

CREATE TABLE IF NOT EXISTS "settings" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"default_reminders" jsonb DEFAULT '[15]'::jsonb,
	"email_notifications" boolean DEFAULT true,
	"push_notifications" boolean DEFAULT true,
	"default_calendar" text DEFAULT 'google',
	"default_calendar_integration_id" integer,
	"default_meeting_duration" integer DEFAULT 30,
	"show_declined_events" boolean DEFAULT false,
	"combined_view" boolean DEFAULT true,
	"preferred_timezone" text DEFAULT 'UTC',
	"working_hours" jsonb DEFAULT '{"0":{"enabled":false,"start":"09:00","end":"17:00"},"1":{"enabled":true,"start":"09:00","end":"17:00"},"2":{"enabled":true,"start":"09:00","end":"17:00"},"3":{"enabled":true,"start":"09:00","end":"17:00"},"4":{"enabled":true,"start":"09:00","end":"17:00"},"5":{"enabled":true,"start":"09:00","end":"17:00"},"6":{"enabled":false,"start":"09:00","end":"17:00"}}'::jsonb,
	"time_format" text DEFAULT '12h',
	"time_blocks" jsonb DEFAULT '[]'::jsonb,
	"metadata" jsonb,
	CONSTRAINT "settings_user_id_unique" UNIQUE("user_id")
);

CREATE TABLE IF NOT EXISTS "slack_integrations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"webhook_url" text NOT NULL,
	"channel_name" text,
	"notify_on_booking" boolean DEFAULT true,
	"notify_on_cancellation" boolean DEFAULT true,
	"notify_on_reschedule" boolean DEFAULT true,
	"notify_on_no_show" boolean DEFAULT false,
	"is_active" boolean DEFAULT true,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "subscriptions" (
	"id" serial PRIMARY KEY NOT NULL,
	"stripe_customer_id" text,
	"stripe_subscription_id" text,
	"plan" text DEFAULT 'free' NOT NULL,
	"status" text DEFAULT 'trialing' NOT NULL,
	"price_id" text,
	"quantity" integer DEFAULT 1,
	"trial_ends_at" timestamp,
	"starts_at" timestamp,
	"current_period_start" timestamp,
	"current_period_end" timestamp,
	"canceled_at" timestamp,
	"ended_at" timestamp,
	"organization_id" integer,
	"team_id" integer,
	"user_id" integer,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	"amount" integer,
	"interval" text,
	CONSTRAINT "subscriptions_stripe_customer_id_unique" UNIQUE("stripe_customer_id"),
	CONSTRAINT "subscriptions_stripe_subscription_id_unique" UNIQUE("stripe_subscription_id")
);

CREATE TABLE IF NOT EXISTS "teams" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"organization_id" integer NOT NULL,
	"stripe_customer_id" text,
	"trial_ends_at" timestamp,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now(),
	CONSTRAINT "teams_stripe_customer_id_unique" UNIQUE("stripe_customer_id")
);

CREATE TABLE IF NOT EXISTS "user_invitations" (
	"id" serial PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"email" text NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"organization_id" integer,
	"team_id" integer,
	"is_comped" boolean DEFAULT false,
	"note" text,
	"invited_by_user_id" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"accepted_at" timestamp,
	"accepted_user_id" integer,
	"created_at" timestamp DEFAULT now(),
	CONSTRAINT "user_invitations_token_unique" UNIQUE("token")
);

CREATE TABLE IF NOT EXISTS "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"password" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false,
	"first_name" text,
	"last_name" text,
	"display_name" text,
	"profile_picture" text,
	"avatar_color" text,
	"bio" text,
	"timezone" text DEFAULT 'UTC',
	"role" text DEFAULT 'user' NOT NULL,
	"organization_id" integer,
	"team_id" integer,
	"stripe_customer_id" text,
	"has_free_access" boolean DEFAULT false,
	"trial_ends_at" timestamp,
	"force_password_change" boolean DEFAULT false,
	CONSTRAINT "users_username_unique" UNIQUE("username"),
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_stripe_customer_id_unique" UNIQUE("stripe_customer_id")
);

CREATE TABLE IF NOT EXISTS "webhook_integrations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"organization_id" integer,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"webhook_secret" text NOT NULL,
	"is_active" boolean DEFAULT true,
	"api_key" text,
	"api_endpoint" text,
	"callback_url" text,
	"callback_secret" text,
	"metadata" jsonb DEFAULT '{}'::jsonb,
	"last_webhook_at" timestamp,
	"webhook_count" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "webhook_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"integration_id" integer NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb,
	"signature" text,
	"signature_valid" boolean DEFAULT false,
	"processed" boolean DEFAULT false,
	"processing_error" text,
	"appointment_id" integer,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "workflow_delayed_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"execution_id" integer NOT NULL,
	"step_id" integer NOT NULL,
	"delay_minutes" integer NOT NULL,
	"fire_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_delayed_steps_execution_id_step_id_key" UNIQUE("execution_id","step_id")
);

CREATE TABLE IF NOT EXISTS "workflow_executions" (
	"id" serial PRIMARY KEY NOT NULL,
	"workflow_id" integer NOT NULL,
	"trigger_data" jsonb DEFAULT '{}'::jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"started_at" timestamp DEFAULT now(),
	"completed_at" timestamp,
	"error_message" text,
	"steps_completed" integer DEFAULT 0,
	"total_steps" integer DEFAULT 0,
	"metadata" jsonb DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS "workflow_step_executions" (
	"id" serial PRIMARY KEY NOT NULL,
	"execution_id" integer NOT NULL,
	"step_id" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"started_at" timestamp,
	"completed_at" timestamp,
	"output" jsonb DEFAULT '{}'::jsonb,
	"error_message" text
);

CREATE TABLE IF NOT EXISTS "workflow_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"workflow_id" integer NOT NULL,
	"action_type" text NOT NULL,
	"action_config" jsonb DEFAULT '{}'::jsonb,
	"order_index" integer NOT NULL,
	"parent_step_id" integer,
	"branch_condition" text,
	"condition_config" jsonb,
	"delay_minutes" integer DEFAULT 0,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "workflows" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"trigger_type" text NOT NULL,
	"trigger_config" jsonb DEFAULT '{}'::jsonb,
	"is_enabled" boolean DEFAULT true,
	"is_template" boolean DEFAULT false,
	"template_id" integer,
	"version" integer DEFAULT 1,
	"is_managed_template" boolean DEFAULT false,
	"managed_template_id" integer,
	"locked_fields" jsonb DEFAULT '[]'::jsonb,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_booking_links_user_slug" ON "booking_links" USING btree ("user_id","slug");

CREATE INDEX IF NOT EXISTS "idx_booking_links_user" ON "booking_links" USING btree ("user_id");

CREATE INDEX IF NOT EXISTS "idx_booking_links_slug" ON "booking_links" USING btree ("slug");

CREATE INDEX IF NOT EXISTS "idx_booking_links_team" ON "booking_links" USING btree ("team_id");

CREATE INDEX IF NOT EXISTS "idx_bookings_link_time" ON "bookings" USING btree ("booking_link_id","start_time");

CREATE INDEX IF NOT EXISTS "idx_bookings_assigned" ON "bookings" USING btree ("assigned_user_id");

CREATE INDEX IF NOT EXISTS "idx_bookings_email" ON "bookings" USING btree ("email");

CREATE INDEX IF NOT EXISTS "idx_integrations_user_type" ON "calendar_integrations" USING btree ("user_id","type");

CREATE INDEX IF NOT EXISTS "idx_events_user_dates" ON "events" USING btree ("user_id","start_time","end_time");

CREATE INDEX IF NOT EXISTS "idx_events_calendar_integration" ON "events" USING btree ("calendar_integration_id");

CREATE INDEX IF NOT EXISTS "idx_events_external" ON "events" USING btree ("external_id","calendar_type");

CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user" ON "password_reset_tokens" USING btree ("user_id");

CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_token" ON "password_reset_tokens" USING btree ("token");

CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_expiry" ON "password_reset_tokens" USING btree ("expires_at");

CREATE INDEX IF NOT EXISTS "idx_settings_user" ON "settings" USING btree ("user_id");

CREATE INDEX IF NOT EXISTS "idx_teams_organization" ON "teams" USING btree ("organization_id");

CREATE INDEX IF NOT EXISTS "idx_users_organization" ON "users" USING btree ("organization_id");

CREATE INDEX IF NOT EXISTS "idx_users_team" ON "users" USING btree ("team_id");

CREATE INDEX IF NOT EXISTS "idx_users_email" ON "users" USING btree ("email");

CREATE INDEX IF NOT EXISTS "idx_users_role" ON "users" USING btree ("role");
`;

// Every non-unique index above, one statement each. createIndexes() in initDB.ts
// runs these on every boot, so they also reach databases that already exist.
export const BOOTSTRAP_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS "idx_booking_links_user" ON "booking_links" USING btree ("user_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_booking_links_slug" ON "booking_links" USING btree ("slug");`,
  `CREATE INDEX IF NOT EXISTS "idx_booking_links_team" ON "booking_links" USING btree ("team_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_bookings_link_time" ON "bookings" USING btree ("booking_link_id","start_time");`,
  `CREATE INDEX IF NOT EXISTS "idx_bookings_assigned" ON "bookings" USING btree ("assigned_user_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_bookings_email" ON "bookings" USING btree ("email");`,
  `CREATE INDEX IF NOT EXISTS "idx_integrations_user_type" ON "calendar_integrations" USING btree ("user_id","type");`,
  `CREATE INDEX IF NOT EXISTS "idx_events_user_dates" ON "events" USING btree ("user_id","start_time","end_time");`,
  `CREATE INDEX IF NOT EXISTS "idx_events_calendar_integration" ON "events" USING btree ("calendar_integration_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_events_external" ON "events" USING btree ("external_id","calendar_type");`,
  `CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user" ON "password_reset_tokens" USING btree ("user_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_token" ON "password_reset_tokens" USING btree ("token");`,
  `CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_expiry" ON "password_reset_tokens" USING btree ("expires_at");`,
  `CREATE INDEX IF NOT EXISTS "idx_settings_user" ON "settings" USING btree ("user_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_teams_organization" ON "teams" USING btree ("organization_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_users_organization" ON "users" USING btree ("organization_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_users_team" ON "users" USING btree ("team_id");`,
  `CREATE INDEX IF NOT EXISTS "idx_users_email" ON "users" USING btree ("email");`,
  `CREATE INDEX IF NOT EXISTS "idx_users_role" ON "users" USING btree ("role");`,
];

// CREATE TABLE for the tables a service makes on first use (its ensure…() helper)
// instead of at boot — the same statements as above, by table name.
export const BOOTSTRAP_LAZY_TABLE_STATEMENTS = {
  rate_limit_hits: `CREATE TABLE IF NOT EXISTS "rate_limit_hits" (
	"key" text PRIMARY KEY NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	"reset_at" timestamp with time zone NOT NULL
);`,
  scheduled_reminders: `CREATE TABLE IF NOT EXISTS "scheduled_reminders" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" integer NOT NULL,
	"minutes_before" integer NOT NULL,
	"fire_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_reminders_event_id_minutes_before_key" UNIQUE("event_id","minutes_before")
);`,
  workflow_delayed_steps: `CREATE TABLE IF NOT EXISTS "workflow_delayed_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"execution_id" integer NOT NULL,
	"step_id" integer NOT NULL,
	"delay_minutes" integer NOT NULL,
	"fire_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_delayed_steps_execution_id_step_id_key" UNIQUE("execution_id","step_id")
);`,
} as const;
