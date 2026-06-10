import mysql, { type Pool } from 'mysql2/promise'
import dotenv from 'dotenv'
dotenv.config()

export const pool: Pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '3306'),
  database: process.env.DB_NAME || 'automotion_db',
  user: process.env.DB_USER || 'automotion',
  password: process.env.DB_PASSWORD || 'password',
  waitForConnections: true,
  connectionLimit: 10,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  // Force consistent collation across all tables to avoid ER_CANT_AGGREGATE_2COLLATIONS
  charset: 'UTF8MB4_UNICODE_CI',
})

const poolEmitter = pool as unknown as NodeJS.EventEmitter

// CRITICAL: without this, any pool-level error (dropped connection, auth
// failure, timeout) becomes an uncaught exception and kills the process.
poolEmitter.on('error', (err: Error) => {
  console.error('[DB Pool] Connection error (server kept alive):', err.message)
})

// Force utf8mb4_unicode_ci on every new connection so string comparisons
// don't collide with tables that use utf8mb4_0900_ai_ci.
poolEmitter.on('connection', (conn: { query: (sql: string) => void }) => {
  conn.query('SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci')
})
