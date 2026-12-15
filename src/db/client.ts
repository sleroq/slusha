import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export function createDb(connectionString: string) {
    const client = postgres(connectionString, { onnotice: () => {} });
    return { db: drizzle(client, { schema }), sql: client, close: () => client.end() };
}

export type Db = ReturnType<typeof createDb>['db'];
export type Sql = ReturnType<typeof createDb>['sql'];
