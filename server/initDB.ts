import { db, pool } from './db';
import { sql } from 'drizzle-orm';
import {
  users, UserRole,
  organizations,
  teams,
  settings
} from '@shared/schema';
import bcrypt from 'bcrypt';
import { BOOTSTRAP_SCHEMA_SQL, BOOTSTRAP_TABLE_COUNT, BOOTSTRAP_INDEX_STATEMENTS } from './bootstrapSchema';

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

    // Ensure performance indexes exist on every boot (idempotent). This is the
    // production apply path for the indexes declared in shared/schema.ts: the
    // Replit deploy runs `node dist/index.js` without `drizzle-kit push`, so on
    // an existing database they would otherwise never be created.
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

// Ensure the schema's performance indexes exist. Idempotent (IF NOT EXISTS) and
// never throws — a failed index must not block application startup.
//
// The statements are GENERATED from the index() declarations in
// shared/schema.ts (server/bootstrapSchema.ts), so this list cannot drift from
// the schema. That matters in both directions: an index made here but missing
// from the schema is one `npm run db:push` DROPs, leaving the hot tables on
// full scans until the next boot; one in the schema but not made here never
// reaches a database that is deployed without a push. To add an index, declare
// it in shared/schema.ts and regenerate — do not write CREATE INDEX here.
//
// Each statement runs on its own, so one that cannot apply (say, a table an old
// database does not have yet) does not take the others down with it.
async function createIndexes(): Promise<void> {
  const failed: string[] = [];
  for (const statement of BOOTSTRAP_INDEX_STATEMENTS) {
    try {
      await pool.query(statement);
    } catch (error) {
      failed.push(`${statement} → ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed.length === 0) {
    console.log(`✅ Performance indexes ensured (${BOOTSTRAP_INDEX_STATEMENTS.length})`);
  } else {
    console.error(
      `⚠️ ${failed.length} of ${BOOTSTRAP_INDEX_STATEMENTS.length} performance indexes could not be ensured (continuing):\n  ` +
      failed.join('\n  ')
    );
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