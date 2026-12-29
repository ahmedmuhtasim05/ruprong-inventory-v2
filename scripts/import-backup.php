<?php
/**
 * One-time importer: loads neon-backup.json into the cPanel MySQL database.
 * Upload this file and neon-backup.json to the same folder in cPanel File Manager,
 * then visit:  https://yourdomain.com/import-backup.php?key=rr-migrate-2026
 * DELETE this file and neon-backup.json immediately after the import succeeds.
 */
set_time_limit(0);
ini_set('memory_limit', '512M');

// ---- FILL IN YOUR CPANEL MYSQL DETAILS BELOW ----
$DB_HOST = 'localhost';
$DB_NAME = 'YOUR_DB_NAME';
$DB_USER = 'YOUR_DB_USER';
$DB_PASS = 'YOUR_DB_PASSWORD';
$IMPORT_KEY = 'rr-migrate-2026';
// --------------------------------------------------

if (!isset($_GET['key']) || $_GET['key'] !== $IMPORT_KEY) {
    http_response_code(403);
    exit('Forbidden. Add ?key=rr-migrate-2026 to the URL.');
}
if ($DB_NAME === 'YOUR_DB_NAME') {
    exit('Edit import-backup.php and fill in your cPanel MySQL database details first.');
}

$backupFile = __DIR__ . '/neon-backup.json';
if (!file_exists($backupFile)) {
    exit('neon-backup.json not found next to import-backup.php.');
}

$charset = 'utf8mb4';
$dsn = "mysql:host={$DB_HOST};dbname={$DB_NAME};charset={$charset}";
$pdo = new PDO($dsn, $DB_USER, $DB_PASS, [
    PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    PDO::ATTR_EMULATE_PREPARES => false,
]);
echo "Connected to MySQL<br>";

$ddl = [
"CREATE TABLE IF NOT EXISTS roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
  permissions TEXT NOT NULL,
  is_super TINYINT(1) DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
"CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role_id INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_users_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
"CREATE TABLE IF NOT EXISTS items (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
"CREATE TABLE IF NOT EXISTS invoices (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
"CREATE TABLE IF NOT EXISTS invoice_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  invoice_id INT NULL,
  item_id INT NULL,
  description TEXT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(12,2) NOT NULL,
  line_total DECIMAL(12,2) NOT NULL,
  CONSTRAINT fk_ii_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE,
  CONSTRAINT fk_ii_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
"CREATE TABLE IF NOT EXISTS settings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  `key` VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin UNIQUE NOT NULL,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
];
foreach ($ddl as $sql) { $pdo->exec($sql); }
echo "Schema ready<br>";

$raw = file_get_contents($backupFile);
$backup = json_decode($raw, true);
if (!is_array($backup)) { exit('Invalid JSON backup file.'); }
$tables = isset($backup['tables']) ? $backup['tables'] : $backup;

$columns = [
  'roles' => ['id', 'name', 'permissions', 'is_super', 'created_at'],
  'users' => ['id', 'username', 'password_hash', 'role_id', 'created_at'],
  'items' => ['id', 'sku', 'name', 'category', 'quantity', 'price', 'cost_price', 'notes', 'image_url', 'created_at', 'updated_at', 'sold_out_at'],
  'invoices' => ['id', 'invoice_no', 'invoice_date', 'customer_name', 'customer_phone', 'customer_address', 'parcel_id', 'discount_type', 'discount_value', 'delivery_charge', 'total', 'created_at'],
  'invoice_items' => ['id', 'invoice_id', 'item_id', 'description', 'quantity', 'unit_price', 'line_total'],
  'settings' => ['id', 'key', 'value', 'updated_at'],
];
$order = ['roles', 'users', 'items', 'invoices', 'invoice_items', 'settings'];

$pdo->exec('SET FOREIGN_KEY_CHECKS = 0');
foreach (array_reverse($order) as $t) { $pdo->exec("DELETE FROM `$t`"); }
$pdo->exec('SET FOREIGN_KEY_CHECKS = 1');

foreach ($order as $t) {
    $rows = isset($tables[$t]) ? $tables[$t] : [];
    $cols = $columns[$t];
    $colSql = implode(', ', array_map(function ($c) { return "`$c`"; }, $cols));
    $placeholders = implode(', ', array_fill(0, count($cols), '?'));
    $stmt = $pdo->prepare("INSERT INTO `$t` ($colSql) VALUES ($placeholders)");
    $count = 0;
    $maxId = 0;
    foreach ($rows as $row) {
        $values = [];
        foreach ($cols as $c) { $values[] = array_key_exists($c, $row) ? $row[$c] : null; }
        $stmt->execute($values);
        $count++;
        if (!empty($row['id'])) { $maxId = max($maxId, (int)$row['id']); }
    }
    if ($maxId > 0) { $pdo->exec("ALTER TABLE `$t` AUTO_INCREMENT = " . ($maxId + 1)); }
    echo "$t: $count rows imported<br>";
    flush();
}

// Ensure default Superadmin role and theme row exist
$pdo->exec("INSERT IGNORE INTO roles (name, permissions, is_super) VALUES ('Superadmin', '[\"home\",\"inventory\",\"invoice\",\"history\",\"reports\",\"settings\"]', 1)");
$pdo->exec("INSERT IGNORE INTO settings (`key`, value) VALUES ('theme_color', '#b8860b')");

echo "<br><b>Import complete!</b> Delete import-backup.php and neon-backup.json now.<br>";
