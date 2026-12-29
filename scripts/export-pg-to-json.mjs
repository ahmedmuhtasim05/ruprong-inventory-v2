/**
 * Export all data from Neon PostgreSQL into a single JSON backup file.
 * Run this on your local computer (requires Node.js 18+ and internet access).
 *
 *   PG_URL="postgres://..." node scripts/export-pg-to-json.mjs
 *
 * Then upload neon-backup.json + import-backup.php to cPanel and open
 * import-backup.php in your browser to populate the MySQL database.
 */
import fs from 'fs/promises';
import path from 'path';
import pg from 'pg';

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
  if (v === null || v === undefined || typeof v === 'string') return v ?? null;
  if (v instanceof Date) {
    return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`;
  }
  return String(v);
}
function toDateOnly(v) {
  if (v === null || v === undefined || typeof v === 'string') return v ? v.slice(0, 10) : null;
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  return String(v).slice(0, 10);
}

const pgUrl = process.env.PG_URL;
if (!pgUrl) {
  console.error('Set PG_URL to your Neon PostgreSQL connection string.');
  process.exit(1);
}

const outFile = process.env.OUT_FILE || path.resolve('neon-backup.json');
const client = new pg.Client({ connectionString: pgUrl, ssl: { rejectUnauthorized: false } });
await client.connect();
console.log('Connected to Neon PostgreSQL');

const data = { exported_at: new Date().toISOString(), tables: {} };
try {
  for (const table of TABLES) {
    const cols = COLUMNS[table].map((c) => `"${c}"`).join(', ');
    const res = await client.query(`SELECT ${cols} FROM "${table}"`);
    data.tables[table] = res.rows.map((row) => {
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
    });
    console.log(`  ${table}: ${data.tables[table].length} rows`);
  }
} finally {
  await client.end();
}

await fs.writeFile(outFile, JSON.stringify(data), 'utf8');
const stats = await fs.stat(outFile);
console.log(`Backup saved: ${outFile} (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);
