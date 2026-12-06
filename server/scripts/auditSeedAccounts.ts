/**
 * Report on, and optionally disable, the seed/demo accounts.
 *
 *   tsx server/scripts/auditSeedAccounts.ts                 # read-only report
 *   tsx server/scripts/auditSeedAccounts.ts --disable --confirm
 *   tsx server/scripts/auditSeedAccounts.ts --enable <id> --confirm
 *
 * Seed accounts are the ones with an example.com / .org / .net email: the demo
 * logins early versions created on first boot. The report says, for each,
 * whether it can still sign in and whether its password is still one of the
 * defaults written in this repository.
 *
 * A production server already disables them when it starts (set
 * KEEP_SEED_ACCOUNTS=true to stop that). This script is for checking, and for
 * acting without a restart.
 *
 * Needs DATABASE_URL (loaded from .env by loadEnv). Always talks to Postgres.
 */
import '../loadEnv';

process.env.USE_POSTGRES = 'true';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const confirm = args.includes('--confirm');
  const disable = args.includes('--disable');
  const enableIndex = args.indexOf('--enable');
  const enableId = enableIndex >= 0 ? Number(args[enableIndex + 1]) : null;

  // Imported after USE_POSTGRES is set so the storage module picks Postgres.
  const { storage } = await import('../storage');
  const { auditSeedAccounts, enableAccount, lockDownSeedAccounts, isSeedAccount } =
    await import('../utils/accountAccess');

  if (enableId !== null) {
    if (!Number.isInteger(enableId)) {
      console.error('Usage: --enable <user id> --confirm');
      process.exitCode = 2;
      return;
    }
    const user = await storage.getUser(enableId);
    if (!user || !isSeedAccount(user)) {
      console.error(`Account ${enableId} is not a seed account.`);
      process.exitCode = 1;
      return;
    }
    if (!confirm) {
      console.log(`Would re-enable account ${enableId} (${user.username}). Add --confirm to do it.`);
      return;
    }
    await enableAccount(enableId);
    console.log(`Re-enabled account ${enableId} (${user.username}). Its password was not restored: set a new one.`);
    return;
  }

  const report = await auditSeedAccounts();
  if (report.length === 0) {
    console.log('No seed accounts found.');
    return;
  }

  console.log('Seed accounts:');
  for (const account of report) {
    console.log(
      `  ${String(account.id).padStart(4)}  ${account.username.padEnd(16)} ${account.role.padEnd(14)} ` +
      `${account.disabled ? 'DISABLED       ' : 'can sign in    '} ` +
      `${account.defaultPassword ? 'DEFAULT PASSWORD' : 'password is not a known default'}`
    );
  }

  const exposed = report.filter(a => !a.disabled && a.defaultPassword);
  console.log(
    exposed.length > 0
      ? `\n${exposed.length} account(s) can be signed into with a password published in the source code.`
      : '\nNo seed account can be signed into with a published password.'
  );

  if (!disable) return;
  if (!confirm) {
    console.log('\nAdd --confirm to disable every seed account that can still sign in.');
    return;
  }

  const result = await lockDownSeedAccounts();
  if (result.skipped) {
    console.error(`\nNothing was disabled: ${result.skipped}.`);
    process.exitCode = 1;
    return;
  }
  for (const account of result.disabled) {
    console.log(`Disabled ${account.id} (${account.username})${account.defaultPassword ? ' and replaced its default password' : ''}.`);
  }
  if (result.disabled.length === 0) console.log('\nAll seed accounts were already disabled.');
}

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100));
