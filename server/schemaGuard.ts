import { is, SQL } from 'drizzle-orm';
import { PgTable, getTableConfig, PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import * as schema from '@shared/schema';

/**
 * Keeps the live database in step with shared/schema.ts, and refuses to let a
 * deploy go live when it cannot.
 *
 * Why this exists: production runs `node dist/index.js` with no migration
 * step, and the SQL files in /migrations are not applied by anything. Schema
 * changes reached production only if someone remembered to add a matching
 * ALTER to initDB.ts - and the one for bookings.external_id was added inside
 * createTables(), which only runs on an empty database. Production already had
 * tables, so the column was never created, and every query that selects from
 * `bookings` (Contacts, Bookings, Analytics, and creating a booking) failed
 * with `column "external_id" does not exist`.
 *
 * Instead of another hand-written ALTER, this derives the expected tables and
 * columns from the Drizzle schema the queries are built from, compares them
 * with what the database actually has, and applies the difference when it is
 * purely additive (CREATE TABLE / ADD COLUMN, both idempotent). Anything it
 * cannot apply is reported as drift, and in production drift stops the boot -
 * so a deploy whose code is ahead of the database fails at startup instead of
 * serving 500s.
 *
 * It never drops, renames or retypes anything.
 */

interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface SchemaDrift {
  missingTables: string[];
  missingColumns: { table: string; column: string }[];
}

export interface SchemaReport {
  /** Statements that were run to bring the database in line. */
  applied: string[];
  /** What is still missing afterwards (empty when the schema is in step). */
  drift: SchemaDrift;
  /** Things that were applied in a looser form than the schema declares. */
  warnings: string[];
}

const dialect = new PgDialect();

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function expectedTables(): PgTable[] {
  // By table name: the schema exports some tables under more than one alias.
  const byName = new Map<string, PgTable>();
  for (const value of Object.values(schema)) {
    if (is(value, PgTable)) byName.set(getTableConfig(value).name, value);
  }
  return Array.from(byName.values());
}

/** Renders a column default as SQL, or null when it has none the database can hold. */
function defaultSql(column: PgColumn): string | null {
  if (!column.hasDefault) return null;
  const value = (column as any).default;
  if (value === undefined) return null; // serial, or a JS-side $defaultFn

  if (is(value, SQL)) {
    const { sql: text, params } = dialect.sqlToQuery(value);
    return params.length === 0 ? text : null;
  }
  if (value === null) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return `'${value.toISOString()}'`;
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === 'object') {
    const type = column.getSQLType();
    const cast = type === 'json' || type === 'jsonb' ? `::${type}` : '';
    return `'${JSON.stringify(value).replace(/'/g, "''")}'${cast}`;
  }
  return null;
}

function columnDefinition(column: PgColumn, opts: { forExistingTable: boolean }, warnings: string[], table: string): string {
  const type = column.getSQLType();
  const parts = [quote(column.name), type];
  const isSerial = /serial/i.test(type);
  const def = isSerial ? null : defaultSql(column);

  if (def !== null) parts.push(`DEFAULT ${def}`);

  if (column.primary) {
    if (opts.forExistingTable) {
      warnings.push(`${table}.${column.name}: primary key not added to an existing table`);
    } else {
      parts.push('PRIMARY KEY');
    }
  } else if (column.notNull && !isSerial) {
    // NOT NULL can only be added to a populated table when there is a default
    // to backfill with. Otherwise add it nullable and say so.
    if (!opts.forExistingTable || def !== null) {
      parts.push('NOT NULL');
    } else {
      warnings.push(`${table}.${column.name}: added as nullable (schema says NOT NULL but has no default to backfill)`);
    }
  }

  if (column.isUnique && !opts.forExistingTable) parts.push('UNIQUE');
  if (column.isUnique && opts.forExistingTable) {
    warnings.push(`${table}.${column.name}: unique constraint not added to an existing table`);
  }

  return parts.join(' ');
}

async function liveColumns(db: Queryable): Promise<Map<string, Set<string>>> {
  const { rows } = await db.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()`
  );
  const live = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!live.has(row.table_name)) live.set(row.table_name, new Set());
    live.get(row.table_name)!.add(row.column_name);
  }
  return live;
}

/** Compares shared/schema.ts with the database. Read-only. */
export async function findSchemaDrift(db: Queryable): Promise<SchemaDrift> {
  const live = await liveColumns(db);
  const drift: SchemaDrift = { missingTables: [], missingColumns: [] };

  for (const table of expectedTables()) {
    const config = getTableConfig(table);
    const columns = live.get(config.name);
    if (!columns) {
      drift.missingTables.push(config.name);
      continue;
    }
    for (const column of config.columns) {
      if (!columns.has(column.name)) {
        drift.missingColumns.push({ table: config.name, column: column.name });
      }
    }
  }

  return drift;
}

export function hasDrift(drift: SchemaDrift): boolean {
  return drift.missingTables.length > 0 || drift.missingColumns.length > 0;
}

export function describeDrift(drift: SchemaDrift): string {
  const lines: string[] = [];
  for (const table of drift.missingTables) lines.push(`missing table ${table}`);
  for (const c of drift.missingColumns) lines.push(`missing column ${c.table}.${c.column}`);
  return lines.join('; ');
}

/**
 * Adds every table and column the schema declares that the database lacks,
 * then reports what (if anything) is still missing.
 */
export async function ensureSchema(db: Queryable): Promise<SchemaReport> {
  const before = await findSchemaDrift(db);
  const applied: string[] = [];
  const warnings: string[] = [];

  if (hasDrift(before)) {
    const missingTables = new Set(before.missingTables);

    for (const table of expectedTables()) {
      const config = getTableConfig(table);
      const statements: string[] = [];

      if (missingTables.has(config.name)) {
        const columns = config.columns
          .map(column => columnDefinition(column, { forExistingTable: false }, warnings, config.name));
        statements.push(`CREATE TABLE IF NOT EXISTS ${quote(config.name)} (\n  ${columns.join(',\n  ')}\n)`);
      } else {
        for (const missing of before.missingColumns.filter(c => c.table === config.name)) {
          const column = config.columns.find(c => c.name === missing.column)!;
          statements.push(
            `ALTER TABLE ${quote(config.name)} ADD COLUMN IF NOT EXISTS ` +
            columnDefinition(column, { forExistingTable: true }, warnings, config.name)
          );
        }
      }

      for (const statement of statements) {
        try {
          await db.query(statement);
          applied.push(statement);
        } catch (err) {
          // Leave it for the drift report below; one failure must not stop
          // the rest from being applied.
          console.error(`❌ Schema guard could not apply: ${statement}\n   ${(err as Error).message}`);
        }
      }
    }
  }

  const drift = applied.length > 0 || hasDrift(before) ? await findSchemaDrift(db) : before;
  return { applied, drift, warnings: Array.from(new Set(warnings)) };
}

/**
 * Whether schema drift should stop the server from starting. On by default in
 * production, so a deploy that is ahead of its database fails instead of
 * serving errors. SCHEMA_DRIFT_ACTION=warn turns it into a log line.
 */
export function driftIsFatal(): boolean {
  const action = (process.env.SCHEMA_DRIFT_ACTION || '').toLowerCase();
  if (action === 'warn') return false;
  if (action === 'fail') return true;
  return process.env.NODE_ENV === 'production';
}

// Last result, for the readiness probe.
let lastReport: SchemaReport | null = null;

export function getLastSchemaReport(): SchemaReport | null {
  return lastReport;
}

/**
 * Boot-time entry point: bring the database in line, log what changed, and
 * throw when it is still behind and that is configured to be fatal.
 */
export async function enforceSchema(db: Queryable): Promise<SchemaReport> {
  const report = await ensureSchema(db);
  lastReport = report;

  for (const statement of report.applied) {
    console.log(`🛠️  Schema guard applied: ${statement.split('\n')[0]}`);
  }
  for (const warning of report.warnings) {
    console.warn(`⚠️ Schema guard: ${warning}`);
  }

  if (hasDrift(report.drift)) {
    const message = `Database schema is behind the application: ${describeDrift(report.drift)}`;
    if (driftIsFatal()) {
      throw new Error(`${message}. Refusing to start (set SCHEMA_DRIFT_ACTION=warn to override).`);
    }
    console.error(`❌ ${message}`);
  } else {
    console.log(
      report.applied.length > 0
        ? `✅ Database schema brought in step with the application (${report.applied.length} change(s))`
        : '✅ Database schema matches the application'
    );
  }

  return report;
}
