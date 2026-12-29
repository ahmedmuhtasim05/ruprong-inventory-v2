/**
 * Copy all live data from Neon PostgreSQL to cPanel MySQL.
 *
 * Usage:
 *   PG_URL="postgres://..." MYSQL_URL="mysql://..." node scripts/migrate-pg-to-mysql.mjs
 *
 * Optional:
 *   BACKUP_FILE="C:/path/neon-backup.json"   (defaults to ./neon-backup.json)
 *   IMPORT_FILE="C:/path/neon-backup.json"   (skip Postgres, import a previous backup)
 *
 * Always writes a JSON backup of the Postgres data before touching MySQL.
 */
import fs from 'fs/promises';
import path from 'path';
import pg from 'pg';
import mysql from 'mysql2/promise';

const TABLES = ['roles', 'users', 'items', 'invoices', 'invoice_items', 'settings'];
const COLUMNS = {
  roles: ['id', 'name', 'permissions', 'is_super', 'created_at'],
  users: ['id', 'username', 'password_hash', 'role_id', 'created_at'],
  items: ['id', 'sku', 'name', 'category', 'quantity', 'price', 'cost_price', 'notes', 'image_url', 'created_at', 'updated_at', 'sold_out_at'],
  invoices: ['id', 'invoice_no', 'invoice_date', 'customer_name', 'customer_phone', 'customer_address', 'parcel_id', 'discount_type', 'discount_value', 'delivery_charge', 'total', 'created_at'],
  invoice_items: ['id', 'invoice_id', 'item_id', 'description', 'quantity', 'unit_price', 'line_total'],
  settings: ['id', 'key', 'value', 'updated_at'],
};

function pad(n) { return String(n).padStart(2, '0'); }
function toDateTime(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Date) {
    return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`;
  }
  return String(v);
}
function toDateOnly(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  return String(v).slice(0, 10);
}

function normalizeRow(table, row) {
  const out = {};
  for (const col of COLUMNS[table]) {
    let v = row[col] === undefined ? null : row[col];
    if (col === 'is_super') v = v === true || v === 1 ? 1 : 0;
    if (col === 'invoice_date') v = toDateOnly(v);
    if (['created_at', 'updated_at', 'sold_out_at'].includes(col)) v = toDateTime(v);
    if (typeof v === 'boolean') v = v ? 1 : 0;
    out[col] = v;
  }
  return out;
}

async function readFromPostgres(pgUrl, backupFile) {
  const client = new pg.Client({ connectionString: pgUrl, ssl: { rejectUnauthorized: false } });
  await client.connect();
  console.log('Connected to Neon PostgreSQL');
  const data = {};
  try {
    for (const table of TABLES) {
      const cols = COLUMNS[table].map((c) => (c === 'key' ? '"key"' : `"${c}"`)).join(', ');
      const res = await client.query(`SELECT ${cols} FROM "${table}"`);
      data[table] = res.rows.map((r) => normalizeRow(table, r));
      console.log(`  ${table}: ${data[table].length} rows`);
    }
  } finally {
    await client.end();
  }
  await fs.writeFile(backupFile, JSON.stringify(data, null, 2), 'utf8');
  console.log(`Backup written to ${backupFile}`);
  return data;
}

async function writeToMysql(mysqlUrl, data) {
  process.env.DATABASE_URL = mysqlUrl;
  const { initDb } = await import('../lib/db.js');
  await initDb();

  const conn = await mysql.createConnection(mysqlUrl, {
    dateStrings: true,
    charset: 'utf8mb4',
    supportBigNumbers: true,
  });
  console.log('Connected to cPanel MySQL');
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of [...TABLES].reverse()) {
      await conn.query(`DELETE FROM \`${table}\``);
    }
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');

    for (const table of TABLES) {
      const rows = data[table] || [];
      const cols = COLUMNS[table];
      const colList = cols.map((c) => `\`${c}\``).join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      // Keep each INSERT well below cPanel's typical 4 MB max_allowed_packet.
      let batch = [];
      let batchBytes = 0;
      let inserted = 0;

      const flush = async () => {
        if (!batch.length) return;
        const values = [];
        const groups = [];
        for (const r of batch) {
          groups.push(`(${placeholders})`);
          values.push(...cols.map((c) => r[c]));
        }
        await conn.query(
          `INSERT INTO \`${table}\` (${colList}) VALUES ${groups.join(', ')}`,
          values
        );
        inserted += batch.length;
        batch = [];
        batchBytes = 0;
      };

      for (const row of rows) {
        const size = JSON.stringify(row).length;
        if (batch.length && batchBytes + size > 750_000) await flush();
        batch.push(row);
        batchBytes += size;
      }
      await flush();

      const maxId = rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
      if (maxId > 0) {
        await conn.query(`ALTER TABLE \`${table}\` AUTO_INCREMENT = ${maxId + 1}`);
      }
      console.log(`  ${table}: inserted ${inserted} rows`);
    }
    console.log('Data migration completed successfully.');
  } finally {
    await conn.end();
  }
}

const importFile = process.env.IMPORT_FILE;
const backupFile = process.env.BACKUP_FILE || path.resolve('neon-backup.json');
let data;
if (importFile) {
  console.log(`Reading backup ${importFile}`);
  data = JSON.parse(await fs.readFile(importFile, 'utf8'));
} else if (process.env.PG_URL) {
  data = await readFromPostgres(process.env.PG_URL, backupFile);
} else {
  console.error('Set PG_URL (Neon connection string) or IMPORT_FILE (previous backup).');
  process.exit(1);
}

if (!process.env.MYSQL_URL) {
  console.error('Set MYSQL_URL (cPanel MySQL connection string).');
  process.exit(1);
}
await writeToMysql(process.env.MYSQL_URL, data);
