/**
 * Generates server/bootstrapSchema.ts — the SQL that builds every table on an
 * empty database — from the Drizzle schema in shared/schema.ts.
 *
 *   tsx server/scripts/generateBootstrapSchema.ts           # rewrite the file
 *   tsx server/scripts/generateBootstrapSchema.ts --check   # fail if it is stale
 *
 * The bootstrap used to be hand-written SQL in initDB.ts and drifted from the
 * schema until a fresh database could not boot. It is now produced by the same
 * engine as `npm run db:push`, so the two cannot disagree; --check (run in CI)
 * catches a schema change that was not followed by a regenerate.
 *
 * Needs no database: it diffs the schema against "nothing".
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import * as schema from '@shared/schema';

// drizzle-kit's ESM build of this entry point throws on load ("Dynamic require
// of fs is not supported"), so load its CommonJS build instead.
const { generateDrizzleJson, generateMigration } =
  createRequire(import.meta.url)('drizzle-kit/api') as typeof import('drizzle-kit/api');

const OUTPUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bootstrapSchema.ts');
const COMMAND = 'tsx server/scripts/generateBootstrapSchema.ts';

/**
 * Tables a service creates on first use rather than at boot (its own
 * `ensure…()` helper), so they also reach a database that was deployed without
 * a push. Each gets its CREATE TABLE exported by name, and the helper runs that
 * instead of a hand-written copy — a copy the schema does not know about is a
 * table `npm run db:push` DROPs, queued rows and all.
 */
const LAZY_TABLES = ['rate_limit_hits', 'scheduled_reminders', 'workflow_delayed_steps'] as const;

/**
 * The bootstrap only runs on an empty database, but `session` may already have
 * been created by connect-pg-simple, so every statement must tolerate its
 * target existing. A statement kind we do not know how to make tolerant is an
 * error here rather than a surprise at boot.
 */
function makeIdempotent(statement: string): string {
  const s = statement.trim();
  if (/^CREATE TABLE (?!IF NOT EXISTS)/.test(s)) {
    return s.replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS ');
  }
  if (/^CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/.test(s)) {
    return s.replace(/^CREATE (UNIQUE )?INDEX /, 'CREATE $1INDEX IF NOT EXISTS ');
  }
  throw new Error(
    `generateBootstrapSchema: don't know how to make this statement idempotent.\n` +
    `Teach makeIdempotent() about it before shipping:\n\n${s}`
  );
}

function withTerminator(statement: string): string {
  return statement.endsWith(';') ? statement : `${statement};`;
}

function escapeForTemplateLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

async function render(): Promise<string> {
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson(schema as Record<string, unknown>),
  );
  if (statements.length === 0) {
    throw new Error('generateBootstrapSchema: the schema produced no statements');
  }

  const idempotent = statements.map(makeIdempotent).map(withTerminator);
  const sqlText = idempotent.join('\n\n');
  const tableCount = statements.filter((s) => s.trim().startsWith('CREATE TABLE')).length;
  // Plain (non-unique) indexes, one statement per entry. initDB.ts re-runs these
  // on every boot so an existing database that never sees `db:push` still gets
  // them. Unique indexes are constraints, not tuning: each needs its own
  // migration step (see scopeBookingLinkSlugToOwner), so they are left out.
  const indexStatements = idempotent.filter((s) => s.startsWith('CREATE INDEX IF NOT EXISTS '));

  const lazyTableStatements = LAZY_TABLES.map((table) => {
    const statement = idempotent.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS "${table}" (`));
    if (!statement) {
      throw new Error(
        `generateBootstrapSchema: "${table}" is created on first use by a service but is not ` +
        `declared in shared/schema.ts. Declare it there (or drop it from LAZY_TABLES).`
      );
    }
    return { table, statement };
  });

  return [
    '// GENERATED FILE — do not edit by hand.',
    '//',
    '// Every table in shared/schema.ts, as the SQL that createTables() in initDB.ts',
    '// runs on an empty database. After changing shared/schema.ts, regenerate with:',
    '//',
    `//   ${COMMAND}`,
    '//',
    `// CI runs the same command with --check and fails if this file is stale.`,
    '',
    `export const BOOTSTRAP_TABLE_COUNT = ${tableCount};`,
    '',
    `export const BOOTSTRAP_SCHEMA_SQL = \`\n${escapeForTemplateLiteral(sqlText)}\n\`;`,
    '',
    '// Every non-unique index above, one statement each. createIndexes() in initDB.ts',
    '// runs these on every boot, so they also reach databases that already exist.',
    'export const BOOTSTRAP_INDEX_STATEMENTS: readonly string[] = [',
    ...indexStatements.map((s) => `  \`${escapeForTemplateLiteral(s)}\`,`),
    '];',
    '',
    '// CREATE TABLE for the tables a service makes on first use (its ensure…() helper)',
    '// instead of at boot — the same statements as above, by table name.',
    'export const BOOTSTRAP_LAZY_TABLE_STATEMENTS = {',
    ...lazyTableStatements.map(
      ({ table, statement }) => `  ${table}: \`${escapeForTemplateLiteral(statement)}\`,`
    ),
    '} as const;',
    '',
  ].join('\n');
}

async function main() {
  const check = process.argv.includes('--check');
  const next = await render();
  const current = existsSync(OUTPUT) ? readFileSync(OUTPUT, 'utf8') : null;

  if (check) {
    if (current === next) {
      console.log('✅ server/bootstrapSchema.ts matches shared/schema.ts');
      return;
    }
    console.error(
      '❌ server/bootstrapSchema.ts is out of date with shared/schema.ts.\n' +
      `   Run \`${COMMAND}\` and commit the result.`
    );
    process.exit(1);
  }

  if (current === next) {
    console.log('✅ server/bootstrapSchema.ts already up to date');
    return;
  }
  writeFileSync(OUTPUT, next);
  console.log('✅ Wrote server/bootstrapSchema.ts');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
