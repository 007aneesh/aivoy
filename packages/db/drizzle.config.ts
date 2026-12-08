import { defineConfig } from 'drizzle-kit';
import { loadConfig, loadEnvFiles } from '@aivoy/config';

loadEnvFiles();
const { database } = loadConfig({ scope: 'database' });

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  dbCredentials: { url: database.url },
  casing: 'snake_case',
});
