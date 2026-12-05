import { db, pool } from './db';
import { sql } from 'drizzle-orm';
import {
  users, UserRole,
  organizations,
  teams,
  settings
} from '@shared/schema';
import bcrypt from 'bcrypt';

// Password hashing function using bcrypt
async function hash(password: string): Promise<string> {
  const saltRounds = 12;
  return await bcrypt.hash(password, saltRounds);
}

// Function to initialize the database with tables and default data
export async function initializeDatabase(): Promise<void> {
  try {
    // Check if tables exist before attempting to create them
    const tablesExist = await checkTablesExist();
    
    if (!tablesExist) {
      console.log('👷 Creating database tables...');
      await createTables();
      console.log('✅ Database tables created successfully');
    } else {
      console.log('✅ Database tables already exist');
      await ensureNewTablesExist();
    }

    // Ensure performance indexes exist on every boot (idempotent). These are the
    // production apply path for the hot-table indexes: the Replit deploy runs
    // `node dist/index.js` without `drizzle-kit push`, so schema-level indexes
    // would otherwise never be created.
    await createIndexes();

    // Booking-link slugs are unique per owner, not platform-wide. Idempotent
    // swap for databases created when the column carried a global UNIQUE.
    await scopeBookingLinkSlugToOwner();

    // One row per connected calendar account, a working primary, and the
    // bookkeeping columns the sync poller needs. Idempotent.
    await ensureCalendarIntegrationIntegrity();

    // Initialize default data if needed
    await initDefaultData();
    
    console.log('✅ Database initialization complete');
  } catch (error) {
    console.error('❌ Error initializing database:', error);
    throw error;
  }
}

// Check if the required tables exist in the database
async function checkTablesExist(): Promise<boolean> {
  try {
    // Use raw pool query instead of db.execute
    const client = await pool.connect();
    try {
      const result = await client.query(`
        SELECT EXISTS (
          SELECT FROM information_schema.tables 
          WHERE table_name = 'users'
        );
      `);
      
      return result.rows[0]?.exists === true;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('❌ Error checking if tables exist:', error);
    return false;
  }
}

async function ensureNewTablesExist(): Promise<void> {
  try {
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS auto_login_tokens (
          id SERIAL PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          user_id INTEGER NOT NULL,
          created_by_user_id INTEGER NOT NULL,
          expires_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          revoked_at TIMESTAMP,
          last_used_at TIMESTAMP,
          use_count INTEGER DEFAULT 0,
          label TEXT
        );
      `);
      console.log('✅ Ensured auto_login_tokens table exists');

      await client.query(`
        CREATE TABLE IF NOT EXISTS user_invitations (
          id SERIAL PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          organization_id INTEGER,
          team_id INTEGER,
          is_comped BOOLEAN DEFAULT FALSE,
          note TEXT,
          invited_by_user_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          expires_at TIMESTAMP NOT NULL,
          accepted_at TIMESTAMP,
          accepted_user_id INTEGER,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);
      console.log('✅ Ensured user_invitations table exists');
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('❌ Error ensuring new tables exist:', error);
  }
}

// Ensure hot-path indexes exist. Idempotent (IF NOT EXISTS) and never throws —
// a failed index must not block application startup.
async function createIndexes(): Promise<void> {
  try {
    await db.execute(sql`
      -- Events
      CREATE INDEX IF NOT EXISTS idx_events_user_dates ON events(user_id, start_time, end_time);
      CREATE INDEX IF NOT EXISTS idx_events_calendar_integration ON events(calendar_integration_id);
      CREATE INDEX IF NOT EXISTS idx_events_external ON events(external_id, calendar_type);
      -- Bookings
      CREATE INDEX IF NOT EXISTS idx_bookings_link_time ON bookings(booking_link_id, start_time);
      CREATE INDEX IF NOT EXISTS idx_bookings_assigned ON bookings(assigned_user_id);
      CREATE INDEX IF NOT EXISTS idx_bookings_email ON bookings(email);
      -- Calendar integrations
      CREATE INDEX IF NOT EXISTS idx_integrations_user_type ON calendar_integrations(user_id, type);
      -- Users
      CREATE INDEX IF NOT EXISTS idx_users_organization ON users(organization_id);
      CREATE INDEX IF NOT EXISTS idx_users_team ON users(team_id);
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
      CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
      -- Booking links
      CREATE INDEX IF NOT EXISTS idx_booking_links_user ON booking_links(user_id);
      CREATE INDEX IF NOT EXISTS idx_booking_links_slug ON booking_links(slug);
      CREATE INDEX IF NOT EXISTS idx_booking_links_team ON booking_links(team_id);
      -- Settings
      CREATE INDEX IF NOT EXISTS idx_settings_user ON settings(user_id);
      -- Password reset tokens
      CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_token ON password_reset_tokens(token);
      CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expiry ON password_reset_tokens(expires_at);
      -- Teams
      CREATE INDEX IF NOT EXISTS idx_teams_organization ON teams(organization_id);
    `);
    console.log('✅ Performance indexes ensured');
  } catch (error) {
    console.error('⚠️ Error ensuring performance indexes (continuing):', error);
  }
}

/**
 * Replace the platform-wide UNIQUE on booking_links.slug with a per-owner one.
 *
 * The public URL already names the owner (/{userPath}/booking/{slug}), and the
 * Brand Voice Interview setup guide has every advisor use the same four slugs —
 * under a global constraint only the first advisor could ever follow it.
 *
 * Drops whichever name the old constraint got (raw SQL: *_slug_key; drizzle
 * push: *_slug_unique) and adds the composite index. Existing rows cannot
 * violate the new index: anything globally unique is unique per user.
 */
async function scopeBookingLinkSlugToOwner(): Promise<void> {
  try {
    await db.execute(sql`
      ALTER TABLE booking_links DROP CONSTRAINT IF EXISTS booking_links_slug_key;
      ALTER TABLE booking_links DROP CONSTRAINT IF EXISTS booking_links_slug_unique;
      DROP INDEX IF EXISTS booking_links_slug_key;
      DROP INDEX IF EXISTS booking_links_slug_unique;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_links_user_slug ON booking_links(user_id, slug);
    `);
    console.log('✅ Booking link slugs scoped to owner (user_id, slug)');
  } catch (error) {
    console.error('⚠️ Error scoping booking link slugs to owner (continuing):', error);
  }
}

/**
 * Repairs calendar_integrations and adds what the sync code relies on.
 *
 * Exported so it can be exercised directly (server/tests/calendarIntegrationDbTest.ts).
 *
 * 1. Columns. last_sync_attempt_at is the poller's claim stamp - it used to
 *    borrow last_synced, which made unread calendars look freshly synced.
 *    The others exist on databases created by createTables() but not on ones
 *    created from migrations/0000_initial.sql.
 *
 * 2. Duplicates. Reconnecting used to append a row each time, so one Google
 *    account could hold several rows for the same calendar: typically an old
 *    disconnected one that kept is_primary (and all the synced events) and a
 *    newer connected one that nothing ever read. Each group is merged into its
 *    best row - connected first, then one that can still refresh, then the most
 *    recently synced. Events and the user's default-calendar setting are moved
 *    across, not dropped.
 *
 * 3. Primary. Where a user has a connected calendar of a type, is_primary sits
 *    on a connected one.
 *
 * 4. Status. Rows that were disconnected before the status column was used are
 *    labelled, so the UI can tell "reconnect needed" (we still hold a refresh
 *    token: the provider cut us off) from "the user disconnected this".
 *
 * 5. A unique index so the duplicates cannot come back. Rows that never learned
 *    their real calendar id ('primary') are left out: two of those may well be
 *    two different accounts.
 */
export async function ensureCalendarIntegrationIntegrity(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`
      ALTER TABLE calendar_integrations ADD COLUMN IF NOT EXISTS last_sync_attempt_at TIMESTAMP;
      ALTER TABLE calendar_integrations ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}';
      ALTER TABLE calendar_integrations ADD COLUMN IF NOT EXISTS status TEXT;
      ALTER TABLE calendar_integrations ADD COLUMN IF NOT EXISTS scope TEXT;
      ALTER TABLE calendar_integrations ADD COLUMN IF NOT EXISTS error TEXT;
    `);

    await client.query('BEGIN');

    const { rows: duplicates } = await client.query(`
      SELECT id, keep_id, is_primary FROM (
        SELECT id, is_primary,
               first_value(id) OVER w AS keep_id,
               row_number() OVER w AS rn
          FROM calendar_integrations
         WHERE type IN ('google', 'outlook', 'zoom')
           AND calendar_id IS NOT NULL
           AND calendar_id NOT IN ('', 'primary', 'calendar')
        WINDOW w AS (
          PARTITION BY user_id, type, calendar_id
          ORDER BY is_connected DESC NULLS LAST,
                   (refresh_token IS NOT NULL) DESC,
                   last_synced DESC NULLS LAST,
                   id DESC
        )
      ) ranked
      WHERE rn > 1
    `);

    for (const { id, keep_id: keepId, is_primary: wasPrimary } of duplicates) {
      // An event both rows imported would otherwise show up twice under the survivor.
      await client.query(
        `DELETE FROM events
          WHERE calendar_integration_id = $1
            AND external_id IS NOT NULL
            AND external_id IN (
              SELECT external_id FROM events
               WHERE calendar_integration_id = $2 AND external_id IS NOT NULL
            )`,
        [id, keepId]
      );
      const moved = await client.query(
        `UPDATE events SET calendar_integration_id = $2 WHERE calendar_integration_id = $1`,
        [id, keepId]
      );
      await client.query(
        `UPDATE settings SET default_calendar_integration_id = $2 WHERE default_calendar_integration_id = $1`,
        [id, keepId]
      );
      if (wasPrimary) {
        await client.query(`UPDATE calendar_integrations SET is_primary = true WHERE id = $1`, [keepId]);
      }
      await client.query(`DELETE FROM calendar_integrations WHERE id = $1`, [id]);
      console.log(
        `🧹 Merged duplicate calendar integration ${id} into ${keepId} (${moved.rowCount} event(s) moved)`
      );
    }

    // Exactly one primary per user and type, on a connected row when there is one.
    const repaired = await client.query(`
      WITH pick AS (
        SELECT DISTINCT ON (user_id, type) user_id, type, id
          FROM calendar_integrations
         WHERE is_connected = true
         ORDER BY user_id, type, is_primary DESC NULLS LAST, id ASC
      )
      UPDATE calendar_integrations ci
         SET is_primary = (ci.id = pick.id)
        FROM pick
       WHERE ci.user_id = pick.user_id
         AND ci.type = pick.type
         AND COALESCE(ci.is_primary, false) <> (ci.id = pick.id)
    `);
    if (repaired.rowCount) {
      console.log(`🧹 Moved the primary flag onto a connected calendar for ${repaired.rowCount} row(s)`);
    }

    await client.query(`
      UPDATE calendar_integrations
         SET status = 'reconnect_required',
             error = COALESCE(error, 'The saved authorization expired or was revoked. Reconnect to restore access.')
       WHERE COALESCE(is_connected, false) = false
         AND status IS NULL
         AND refresh_token IS NOT NULL
         AND type IN ('google', 'outlook', 'zoom');

      UPDATE calendar_integrations
         SET status = 'disconnected'
       WHERE COALESCE(is_connected, false) = false
         AND status IS NULL
         AND refresh_token IS NULL
         AND type IN ('google', 'outlook', 'zoom');
    `);

    await client.query('COMMIT');

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_integrations_user_type_calendar
        ON calendar_integrations(user_id, type, calendar_id)
        WHERE type IN ('google', 'outlook', 'zoom')
          AND calendar_id IS NOT NULL
          AND calendar_id NOT IN ('', 'primary', 'calendar');
    `);

    console.log('✅ Calendar integrations checked (duplicates merged, primary repaired)');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('⚠️ Error repairing calendar integrations (continuing):', error);
  } finally {
    client.release();
  }
}

// Create tables in the database
async function createTables(): Promise<void> {
  try {
    // Execute SQL statements to create tables
    await db.execute(sql`
      -- Users table
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        email_verified BOOLEAN DEFAULT FALSE,
        display_name TEXT,
        profile_picture TEXT,
        avatar_color TEXT,
        bio TEXT,
        timezone TEXT DEFAULT 'UTC',
        role TEXT NOT NULL DEFAULT 'user',
        organization_id INTEGER,
        team_id INTEGER
      );

      -- Organizations table
      CREATE TABLE IF NOT EXISTS organizations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      -- Teams table
      CREATE TABLE IF NOT EXISTS teams (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        organization_id INTEGER NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      -- Calendar Integrations table
      CREATE TABLE IF NOT EXISTS calendar_integrations (
        id SERIAL PRIMARY KEY,
        name TEXT,
        type TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        access_token TEXT,
        refresh_token TEXT,
        expires_at TIMESTAMP,
        calendar_id TEXT,
        last_synced TIMESTAMP,
        last_sync_attempt_at TIMESTAMP,
        settings JSONB DEFAULT '{}',
        status TEXT,
        scope TEXT,
        error TEXT,
        metadata JSONB DEFAULT '{}',
        is_connected BOOLEAN DEFAULT FALSE,
        is_primary BOOLEAN DEFAULT FALSE,
        webhook_url TEXT,
        api_key TEXT
      );

      -- Events table
      CREATE TABLE IF NOT EXISTS events (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        start_time TIMESTAMP NOT NULL,
        end_time TIMESTAMP NOT NULL,
        timezone TEXT,
        description TEXT,
        location TEXT,
        meeting_url TEXT,
        is_all_day BOOLEAN DEFAULT FALSE,
        status TEXT,
        external_id TEXT,
        calendar_type TEXT,
        calendar_integration_id INTEGER,
        attendees JSONB DEFAULT '[]',
        reminders JSONB DEFAULT '[]',
        visibility TEXT,
        recurrence TEXT
      );

      -- Booking Links table
      CREATE TABLE IF NOT EXISTS booking_links (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        slug TEXT NOT NULL,
        duration INTEGER NOT NULL,
        team_id INTEGER,
        description TEXT,
        is_team_booking BOOLEAN DEFAULT FALSE,
        team_member_ids JSONB DEFAULT '[]',
        assignment_method TEXT DEFAULT 'round-robin',
        availability JSONB DEFAULT '{"window":30,"days":["1","2","3","4","5"],"hours":{"start":"09:00","end":"17:00"}}',
        buffer_before INTEGER DEFAULT 0,
        buffer_after INTEGER DEFAULT 0,
        max_bookings_per_day INTEGER DEFAULT 0,
        lead_time INTEGER DEFAULT 60,
        meeting_type TEXT DEFAULT 'in-person',
        location TEXT,
        meeting_url TEXT,
        start_time_increment INTEGER DEFAULT 30,
        is_hidden BOOLEAN DEFAULT FALSE,
        availability_schedule_id INTEGER,
        brand_logo TEXT,
        brand_color TEXT,
        remove_branding BOOLEAN DEFAULT FALSE,
        redirect_url TEXT,
        confirmation_message TEXT,
        confirmation_cta JSONB,
        is_one_off BOOLEAN DEFAULT FALSE,
        is_expired BOOLEAN DEFAULT FALSE,
        require_payment BOOLEAN DEFAULT FALSE,
        price INTEGER,
        currency TEXT DEFAULT 'usd',
        auto_create_meet_link BOOLEAN DEFAULT FALSE,
        team_member_weights JSONB DEFAULT '{}',
        max_bookings_per_week INTEGER DEFAULT 0,
        max_bookings_per_month INTEGER DEFAULT 0,
        is_collective BOOLEAN DEFAULT FALSE,
        is_managed_template BOOLEAN DEFAULT FALSE,
        managed_template_id INTEGER,
        locked_fields JSONB DEFAULT '[]'
      );

      -- Attribution reference carried in from whoever linked the client here
      -- (?external_id= / ?utm_content=). Echoed back on the booking webhook.
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_id TEXT;

      -- Add missing columns to booking_links for existing databases
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS meeting_type TEXT DEFAULT 'in-person';
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS location TEXT;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS meeting_url TEXT;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS start_time_increment INTEGER DEFAULT 30;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS availability_schedule_id INTEGER;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS brand_logo TEXT;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS brand_color TEXT;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS remove_branding BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS redirect_url TEXT;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS confirmation_message TEXT;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS confirmation_cta JSONB;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS is_one_off BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS is_expired BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS require_payment BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS price INTEGER;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'usd';
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS auto_create_meet_link BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS team_member_weights JSONB DEFAULT '{}';
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS max_bookings_per_week INTEGER DEFAULT 0;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS max_bookings_per_month INTEGER DEFAULT 0;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS is_collective BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS is_managed_template BOOLEAN DEFAULT FALSE;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS managed_template_id INTEGER;
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS locked_fields JSONB DEFAULT '[]';
      ALTER TABLE booking_links ADD COLUMN IF NOT EXISTS availability JSONB DEFAULT '{"window":30,"days":["1","2","3","4","5"],"hours":{"start":"09:00","end":"17:00"}}';

      -- Bookings table
      CREATE TABLE IF NOT EXISTS bookings (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        start_time TIMESTAMP NOT NULL,
        end_time TIMESTAMP NOT NULL,
        booking_link_id INTEGER NOT NULL,
        status TEXT DEFAULT 'pending',
        notes TEXT,
        event_id INTEGER,
        assigned_user_id INTEGER
      );

      -- Auto-login tokens table
      CREATE TABLE IF NOT EXISTS auto_login_tokens (
        id SERIAL PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        user_id INTEGER NOT NULL,
        created_by_user_id INTEGER NOT NULL,
        expires_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        revoked_at TIMESTAMP,
        last_used_at TIMESTAMP,
        use_count INTEGER DEFAULT 0,
        label TEXT
      );

      -- Settings table
      CREATE TABLE IF NOT EXISTS settings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL UNIQUE,
        default_reminders JSONB DEFAULT '[15]',
        email_notifications BOOLEAN DEFAULT TRUE,
        push_notifications BOOLEAN DEFAULT TRUE,
        default_calendar TEXT,
        default_calendar_integration_id INTEGER,
        default_meeting_duration INTEGER DEFAULT 30,
        show_declined_events BOOLEAN DEFAULT FALSE,
        combined_view BOOLEAN DEFAULT TRUE,
        working_hours JSONB DEFAULT '{"0":{"enabled":false,"start":"09:00","end":"17:00"},"1":{"enabled":true,"start":"09:00","end":"17:00"},"2":{"enabled":true,"start":"09:00","end":"17:00"},"3":{"enabled":true,"start":"09:00","end":"17:00"},"4":{"enabled":true,"start":"09:00","end":"17:00"},"5":{"enabled":true,"start":"09:00","end":"17:00"},"6":{"enabled":false,"start":"09:00","end":"17:00"}}',
        time_format TEXT DEFAULT '12h',
        time_blocks JSONB DEFAULT '[]'
      );
    `);
  } catch (error) {
    console.error('❌ Error creating tables:', error);
    throw error;
  }
}

// Initialize default data in the database
async function initDefaultData(): Promise<void> {
  try {
    // Check for existing organization and team first
    const existingOrgs = await db.select()
      .from(organizations)
      .where(sql`name = 'Default Organization'`)
      .limit(1);
    
    let organizationId: number;
    let teamId: number;
    
    if (existingOrgs.length > 0) {
      // Organization exists
      organizationId = existingOrgs[0].id;
      
      // Find associated team
      const existingTeams = await db.select()
        .from(teams)
        .where(sql`organization_id = ${organizationId}`)
        .limit(1);
      
      if (existingTeams.length > 0) {
        teamId = existingTeams[0].id;
      } else {
        // Create team for existing org
        const teamResult = await db.insert(teams)
          .values({
            name: 'Default Team',
            organizationId,
            description: 'Default team created during initialization',
          })
          .returning();
        
        teamId = teamResult[0].id;
      }
    } else {
      console.log('🏢 Creating default organization and team...');
      
      // Create default organization
      const orgResult = await db.insert(organizations)
        .values({
          name: 'Default Organization',
          description: 'Default organization created during initialization',
        })
        .returning();
      
      organizationId = orgResult[0].id;
      
      // Create default team
      const teamResult = await db.insert(teams)
        .values({
          name: 'Default Team',
          organizationId,
          description: 'Default team created during initialization',
        })
        .returning();
      
      teamId = teamResult[0].id;
    }
    
    // Check if we already have an admin user
    const existingAdmin = await db.select()
      .from(users)
      .where(sql`role = ${UserRole.ADMIN}`)
      .limit(1);
    
    // Default settings for users
    const defaultWorkingHours = {
      0: { enabled: false, start: "09:00", end: "17:00" }, // Sunday
      1: { enabled: true, start: "09:00", end: "17:00" },  // Monday
      2: { enabled: true, start: "09:00", end: "17:00" },  // Tuesday
      3: { enabled: true, start: "09:00", end: "17:00" },  // Wednesday
      4: { enabled: true, start: "09:00", end: "17:00" },  // Thursday
      5: { enabled: true, start: "09:00", end: "17:00" },  // Friday
      6: { enabled: false, start: "09:00", end: "17:00" }  // Saturday
    };
    
    // SECURITY: Only create demo accounts in development mode
    // In production, admins should be created manually or through a secure setup process
    const demoAccounts = process.env.NODE_ENV === 'development' &&
      process.env.SEED_DEMO_ACCOUNTS === 'true' ? [
      {
        username: 'admin',
        password: 'adminpass',
        email: 'admin@example.com',
        displayName: 'Administrator',
        role: UserRole.ADMIN
      },
      {
        username: 'companyadmin',
        password: 'companypass',
        email: 'companyadmin@example.com',
        displayName: 'Company Admin',
        role: UserRole.COMPANY_ADMIN
      },
      {
        username: 'teammanager',
        password: 'teampass',
        email: 'teammanager@example.com',
        displayName: 'Team Manager',
        role: UserRole.TEAM_MANAGER
      },
      {
        username: 'testuser',
        password: 'password',
        email: 'testuser@example.com',
        displayName: 'Test User',
        role: UserRole.USER
      }
    ] : []; // No demo accounts in production

    if (demoAccounts.length === 0) {
      console.log('Demo account creation disabled');
    }

    for (const account of demoAccounts) {
      // Check if user already exists
      const existingUser = await db.select().from(users).where(sql`username = ${account.username}`).limit(1);
      
      if (existingUser.length === 0) {
        // Create new user
        const passwordHash = await hash(account.password);
        const userResult = await db.insert(users)
          .values({
            username: account.username,
            password: passwordHash,
            email: account.email,
            emailVerified: true,
            displayName: account.displayName,
            role: account.role,
            organizationId,
            teamId,
          })
          .returning();
        
        const userId = userResult[0].id;
        
        // Create default settings for user
        await db.insert(settings)
          .values({
            userId: userId,
            defaultReminders: [15],
            emailNotifications: true,
            pushNotifications: true,
            defaultCalendar: 'google',
            defaultMeetingDuration: 30,
            showDeclinedEvents: false,
            combinedView: true,
            workingHours: defaultWorkingHours,
            timeFormat: '12h',
            timeBlocks: []
          });
        
        console.log(`✅ Created ${account.role} user: ${account.username}`);
      }
    }
    
    console.log('✅ Demo accounts setup complete');
  } catch (error) {
    console.error('❌ Error initializing default data:', error);
    throw error;
  }
}