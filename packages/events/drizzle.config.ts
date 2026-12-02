import { defineConfig } from 'drizzle-kit';

/**
 * Drizzle Kit configuration (WH-SPEC-001 §28.2 names a type-safe migration tool as the
 * default). Migrations live in this package because it owns the fact layer.
 *
 * The connection string is READ FROM THE ENVIRONMENT ONLY — never committed (§41.1,
 * §17.5.2). `.env.example` documents the variable names.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  migrations: {
    table: 'schema_migrations',
    schema: 'public',
  },
  // Keep generated SQL in plain files so it can be reviewed in a diff like any code.
  verbose: true,
  strict: true,
});
