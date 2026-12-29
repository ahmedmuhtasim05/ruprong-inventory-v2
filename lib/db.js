import mysql from 'mysql2/promise';

// MySQL-compatible database adapter.
// Keeps the original db.query(text, params) / db.getClient() API so all routes
// can use $1, $2, ... placeholders while running on cPanel MySQL / MariaDB.

const globalForDb = globalThis;

function createPool() {
  const config = {
    dateStrings: true,        // DATE/DATETIME come back as strings like pg
    decimalNumbers: false,    // DECIMAL comes back as string like pg
    supportBigNumbers: true,
    charset: 'utf8mb4',
    connectionLimit: 10,
    idleTimeout: 30000,
    connectTimeout: 10000,
  };

  if (process.env.DB_HOST) {
    return mysql.createPool({
      ...config,
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME,
    });
  }

  // DATABASE_URL=mysql://user:password@host:3306/dbname
  return mysql.createPool(process.env.DATABASE_URL, config);
}

function getPool() {
  if (!globalForDb._mysqlPool) {
    globalForDb._mysqlPool = createPool();
  }
  return globalForDb._mysqlPool;
}

// Convert Postgres-style $1, $2 placeholders to MySQL ? placeholders,
// preserving the exact order in which placeholders appear in the SQL.
// Also supports native MySQL '?' placeholders (passed through as-is).
function toMySql(text, params = []) {
  if (/\$\d+/.test(text)) {
    const values = [];
    const sql = text.replace(/\$(\d+)/g, (_, n) => {
      const idx = Number(n) - 1;
      if (idx < 0 || idx >= params.length) {
        throw new Error(`Missing query parameter for $${n}`);
      }
      values.push(params[idx]);
      return '?';
    });
    return { sql, values };
  }
  // Native '?' placeholders (or no params) — pass through.
  return { sql: text, values: params };
}

function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const r = { ...row };
    if ('is_super' in r) r.is_super = Number(r.is_super) === 1;
    if ('has_image' in r) r.has_image = Number(r.has_image) === 1;
    return r;
  });
}

function normalizeError(err) {
  // Keep the app's existing duplicate-key handling (err.code === '23505').
  if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
    err.code = '23505';
  }
  return err;
}

async function run(executor, text, params = []) {
  const { sql, values } = toMySql(text, params);
  try {
    const [result] = await executor.query(sql, values);
    const rows = normalizeRows(result);
    return {
      rows,
      insertId: result && result.insertId ? Number(result.insertId) : undefined,
      affectedRows: result && result.affectedRows !== undefined ? Number(result.affectedRows) : undefined,
    };
  } catch (err) {
    throw normalizeError(err);
  }
}

export const db = {
  query: (text, params) => run(getPool(), text, params),
  getClient: async () => {
    const conn = await getPool().getConnection();
    return {
      query: (text, params) => run(conn, text, params),
      release: () => conn.release(),
    };
  },
};

// ---- Idempotent schema helpers (MySQL has no CREATE INDEX IF NOT EXISTS) ----

async function columnExists(client, table, column) {
  const [rows] = await client.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  return rows.length > 0;
}

async function indexExists(client, table, indexName) {
  const [rows] = await client.query(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, indexName]
  );
  return rows.length > 0;
}

async function ensureColumn(client, table, column, definition) {
  if (!(await columnExists(client, table, column))) {
    await client.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }
}

async function ensureIndex(client, table, indexName, columns) {
  if (!(await indexExists(client, table, indexName))) {
    await client.query(`CREATE INDEX \`${indexName}\` ON \`${table}\` (${columns})`);
  }
}

export async function initDb() {
  const conn = await getPool().getConnection();
  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS roles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
        permissions TEXT NOT NULL,
        is_super TINYINT(1) DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role_id INT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_users_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        sku VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
        name TEXT NOT NULL,
        category TEXT DEFAULT '',
        quantity INT DEFAULT 0,
        price DECIMAL(12,2) DEFAULT 0.00,
        cost_price DECIMAL(12,2) NULL,
        notes TEXT,
        image_url LONGTEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        sold_out_at DATETIME NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS invoices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        invoice_no VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
        invoice_date DATE NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT,
        customer_address TEXT,
        parcel_id TEXT,
        discount_type TEXT,
        discount_value DECIMAL(12,2) DEFAULT 0.00,
        delivery_charge DECIMAL(12,2) DEFAULT 0.00,
        total DECIMAL(12,2) DEFAULT 0.00,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS invoice_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        invoice_id INT NULL,
        item_id INT NULL,
        description TEXT NOT NULL,
        quantity INT NOT NULL,
        unit_price DECIMAL(12,2) NOT NULL,
        line_total DECIMAL(12,2) NOT NULL,
        CONSTRAINT fk_ii_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE,
        CONSTRAINT fk_ii_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS settings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        \`key\` VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
        value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Self-heal columns for databases created by older versions.
    await ensureColumn(conn, 'items', 'sold_out_at', 'DATETIME NULL');
    await ensureColumn(conn, 'items', 'updated_at', 'DATETIME DEFAULT CURRENT_TIMESTAMP');
    await ensureColumn(conn, 'items', 'image_url', 'LONGTEXT');
    await ensureColumn(conn, 'invoices', 'created_at', 'DATETIME DEFAULT CURRENT_TIMESTAMP');
    await ensureColumn(conn, 'users', 'role_id', 'INT NULL');

    await ensureIndex(conn, 'items', 'idx_items_sku', 'sku');
    await ensureIndex(conn, 'items', 'idx_items_name', 'name(100)');
    await ensureIndex(conn, 'items', 'idx_items_category', 'category(100)');
    await ensureIndex(conn, 'invoices', 'idx_invoices_no', 'invoice_no');
    await ensureIndex(conn, 'invoices', 'idx_invoices_date', 'invoice_date');
    await ensureIndex(conn, 'invoice_items', 'idx_invoice_items_invoice', 'invoice_id');
    await ensureIndex(conn, 'invoice_items', 'idx_invoice_items_item', 'item_id');

    await conn.query(`
      INSERT IGNORE INTO roles (name, permissions, is_super)
      VALUES ('Superadmin', '["home","inventory","invoice","history","reports","settings"]', 1)
    `);
    await conn.query(`
      UPDATE users
      SET role_id = (SELECT id FROM roles WHERE is_super = 1 LIMIT 1)
      WHERE role_id IS NULL
    `);
    await conn.query(`
      INSERT IGNORE INTO settings (\`key\`, value) VALUES ('theme_color', '#b8860b')
    `);

    console.log('Database initialized successfully');
  } finally {
    conn.release();
  }
}
