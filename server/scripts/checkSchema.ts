/**
 * Compares the database with shared/schema.ts and exits non-zero when the
 * database is behind. Use it as a gate before or after a deploy:
 *
 *   DATABASE_URL=... npx tsx server/scripts/checkSchema.ts           # report only
 *   DATABASE_URL=... npx tsx server/scripts/checkSchema.ts --apply   # add what is missing
 *
 * --apply only ever runs CREATE TABLE / ADD COLUMN (both IF NOT EXISTS). The
 * server does the same on boot; this is the way to do it ahead of a deploy, or
 * to find out what a deploy would change.
 */
import pkg from 'pg';
import { findSchemaDrift, ensureSchema, hasDrift, describeDrift } from '../schemaGuard';

const { Client } = pkg;

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set.');
    process.exit(2);
  }
  const apply = process.argv.includes('--apply');
  const local = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: local ? false : { rejectUnauthorized: true },
  });
  await client.connect();

  try {
    if (apply) {
      const report = await ensureSchema(client);
      for (const statement of report.applied) console.log(`applied: ${statement.split('\n')[0]}`);
      for (const warning of report.warnings) console.warn(`warning: ${warning}`);
      if (hasDrift(report.drift)) {
        console.error(`STILL BEHIND: ${describeDrift(report.drift)}`);
        process.exitCode = 1;
      } else {
        console.log(`Database schema is in step with the application (${report.applied.length} change(s) applied).`);
      }
      return;
    }

    const drift = await findSchemaDrift(client);
    if (hasDrift(drift)) {
      console.error(`BEHIND: ${describeDrift(drift)}`);
      console.error('Run again with --apply to add what is missing.');
      process.exitCode = 1;
    } else {
      console.log('Database schema is in step with the application.');
    }
  } finally {
    await client.end();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
