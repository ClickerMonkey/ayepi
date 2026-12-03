import pg from 'pg';
import type { PgPool } from '../src/index';
/** A node-postgres Pool is a PgPool as is (checked at compile time). */
export const asPool = (pool: pg.Pool): PgPool => pool;
