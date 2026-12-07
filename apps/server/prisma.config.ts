import path from 'node:path';
import { defineConfig } from 'prisma/config';

// Gleiche Datenbank wie der Server: DATA_DIR/postwerk.db (überschreibbar per DATABASE_URL)
const dataDir = path.resolve(process.env.DATA_DIR ?? './data');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL ?? `file:${path.join(dataDir, 'postwerk.db')}` },
});
