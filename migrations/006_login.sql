-- Minimal user table for telecaller JWT login. Aligned with the finance
-- module's `login` table so the same controller code can be lifted when the
-- gateways merge.

CREATE TABLE IF NOT EXISTS login (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(80) NOT NULL UNIQUE,
  password VARCHAR(255) NOT NULL,          -- md5 hash, to match existing pattern
  role ENUM('telecaller','manager','admin') NOT NULL DEFAULT 'telecaller',
  full_name VARCHAR(150) NULL,
  email VARCHAR(150) NULL,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
