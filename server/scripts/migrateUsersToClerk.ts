/**
 * Move existing users into Clerk. See server/auth/clerkMigration.ts for what
 * is sent and why.
 *
 *   tsx server/scripts/migrateUsersToClerk.ts                 # dry run (default): plan + CSV, no changes
 *   tsx server/scripts/migrateUsersToClerk.ts --live          # create the Clerk users and link them
 *   tsx server/scripts/migrateUsersToClerk.ts --live --limit 5   # try a few first
 *   tsx server/scripts/migrateUsersToClerk.ts --report path.csv
 *
 * Needs DATABASE_URL, and for --live the real CLERK_SECRET_KEY of the
 * instance you are migrating into (development first, then production).
 * Re-runnable: linked users are skipped. Writes a CSV with one row per user;
 * every row whose outcome is "failed" needs a person to look at it.
 */
import '../loadEnv';
import fs from 'fs';

process.env.USE_POSTGRES = process.env.MIGRATE_USE_MEMORY === 'true' ? '' : 'true';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const live = process.argv.includes('--live');
  const limit = arg('--limit') ? Number(arg('--limit')) : Infinity;
  const reportPath = arg('--report') || `clerk-migration-${live ? 'live' : 'dry-run'}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;

  if (live) {
    const key = process.env.CLERK_SECRET_KEY || '';
    if (!/^sk_(test|live)_[A-Za-z0-9]{20,}$/.test(key)) {
      console.error('--live needs the real CLERK_SECRET_KEY of the target instance (sk_test_… or sk_live_…).');
      process.exitCode = 2;
      return;
    }
    console.log(`Migrating into the ${key.startsWith('sk_live_') ? 'PRODUCTION' : 'development'} Clerk instance.`);
  }

  if (process.env.USE_POSTGRES === 'true') {
    const { linkUsersToClerk } = await import('../initDB');
    await linkUsersToClerk(); // make sure clerk_user_id / deactivated_at exist
  }
  const { storage } = await import('../storage');
  const { planMigration, migrateOne, backendClerkUsers, toCsv } = await import('../auth/clerkMigration');

  const users = await storage.getAllUsers();
  const plan = planMigration(users);
  const batch = plan.toMigrate.slice(0, limit);
  const rows = [...plan.rows];

  if (!live) {
    for (const p of batch) {
      rows.push({ userId: p.userId, email: p.email, oldUsername: p.oldUsername, clerkUsername: p.clerkUsername, outcome: 'would_create', clerkUserId: '', detail: p.warnings.join('; ') });
    }
  } else {
    const clerk = await backendClerkUsers();
    let n = 0;
    for (const p of batch) {
      const row = await migrateOne(p, clerk);
      rows.push(row);
      n++;
      if (row.outcome === 'failed') console.warn(`  FAILED users.id ${p.userId} <${p.email}>: ${row.detail}`);
      if (n % 25 === 0) console.log(`  ${n}/${batch.length}…`);
    }
  }

  rows.sort((a, b) => a.userId - b.userId);
  fs.writeFileSync(reportPath, toCsv(rows));

  const count = (o: string) => rows.filter((r) => r.outcome === o).length;
  console.log(`\nUsers in database: ${users.length}`);
  for (const o of ['would_create', 'created', 'linked_existing', 'skipped_already_linked', 'skipped_deactivated', 'failed']) {
    if (count(o)) console.log(`  ${o.padEnd(24)} ${count(o)}`);
  }
  const warned = rows.filter((r) => r.outcome !== 'failed' && r.detail).length;
  if (warned) console.log(`  (with notes)             ${warned}  (username changed, no password, unverified email…)`);
  if (plan.toMigrate.length > batch.length) console.log(`  not attempted (--limit)  ${plan.toMigrate.length - batch.length}`);
  console.log(`\nReport: ${reportPath}`);
  if (count('failed')) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => setTimeout(() => process.exit(), 100));
