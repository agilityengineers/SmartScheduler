import { db, pool } from './db';
import { sql } from 'drizzle-orm';
import {
  users, UserRole,
  organizations,
  teams,
  settings
} from '@shared/schema';
import bcrypt from 'bcrypt';
import { BOOTSTRAP_SCHEMA_SQL, BOOTSTRAP_TABLE_COUNT } from './bootstrapSchema';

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

// Create every table on an empty database. Runs only when the database has no
// tables yet (see checkTablesExist).
//
// The SQL comes from server/bootstrapSchema.ts, which is GENERATED from
// shared/schema.ts by the same engine as `npm run db:push` — so a fresh
// database boots with the full schema and no separate push. Do not hand-write
// table SQL here: that copy drifted from the schema until an empty database
// could not boot at all. After a schema change, regenerate with
// `tsx server/scripts/generateBootstrapSchema.ts` (CI fails if you forget).
//
// It is sent as one batch, which Postgres runs in a single implicit
// transaction: a failure leaves the database empty rather than half-built.
async function createTables(): Promise<void> {
  try {
    await pool.query(BOOTSTRAP_SCHEMA_SQL);
    console.log(`✅ Created ${BOOTSTRAP_TABLE_COUNT} tables from the schema`);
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