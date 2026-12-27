import { setupPostgres, createDb } from "../src/db";

const url = process.env.DATABASE_URL;
if (url) await setupPostgres(url);
else await createDb();
console.log(`Seeded ${url ? "DATABASE_URL" : "embedded database (.data/pg)"}`);
process.exit(0);
