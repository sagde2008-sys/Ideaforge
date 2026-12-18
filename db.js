'use strict';
/*
 * CampusBite database layer.
 * Uses SQLite through Node.js's built-in "node:sqlite" module (Node.js 22.13 or newer).
 * The database is stored in the file campusbite.db next to this file.
 */
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'campusbite.db');
const db = new DatabaseSync(DB_FILE);

db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS counters (
    name      TEXT PRIMARY KEY,
    category  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS menu_items (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    category     TEXT NOT NULL,
    counter      TEXT NOT NULL REFERENCES counters(name),
    price        INTEGER NOT NULL,
    ingredients  TEXT NOT NULL,           -- JSON array
    allergens    TEXT NOT NULL,           -- JSON array
    available    INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS users (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    reg         TEXT NOT NULL UNIQUE,
    allergens   TEXT NOT NULL,            -- JSON array
    salt        TEXT NOT NULL,
    hash        TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS staff (
    staff_id  TEXT PRIMARY KEY,
    name      TEXT NOT NULL,
    counter   TEXT NOT NULL REFERENCES counters(name),
    salt      TEXT NOT NULL,
    hash      TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token       TEXT PRIMARY KEY,
    subject_id  TEXT NOT NULL,
    role        TEXT NOT NULL CHECK (role IN ('student', 'staff')),
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id),
    student_name  TEXT NOT NULL,
    student_reg   TEXT NOT NULL,
    order_type    TEXT NOT NULL CHECK (order_type IN ('individual', 'group')),
    people        INTEGER NOT NULL,
    timing        TEXT NOT NULL CHECK (timing IN ('immediate', 'scheduled')),
    collection    TEXT,
    payment       TEXT NOT NULL,
    subtotal      INTEGER NOT NULL,
    fee           INTEGER NOT NULL,
    total         INTEGER NOT NULL,
    placed_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id  TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_id   TEXT NOT NULL,
    name      TEXT NOT NULL,
    price     INTEGER NOT NULL,
    qty       INTEGER NOT NULL,
    counter   TEXT NOT NULL,
    category  TEXT NOT NULL
  );

  -- One row per counter in an order: its token and its own status
  CREATE TABLE IF NOT EXISTS order_counters (
    order_id  TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    counter   TEXT NOT NULL,
    token     TEXT NOT NULL UNIQUE,
    status    TEXT NOT NULL CHECK (status IN ('pending', 'preparing', 'ready', 'collected', 'rejected')),
    PRIMARY KEY (order_id, counter)
  );

  CREATE INDEX IF NOT EXISTS idx_order_items_counter ON order_items(counter);
  CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
`);

/* ---------- rules ---------- */
const GRACE_MINUTES = 15;        // collect within 15 minutes or the order is cancelled
const CANCEL_FEE_RATE = 0.10;    // cancellation fee: 10% of the amount paid

/* ---------- upgrades for databases created by earlier versions ---------- */
function hasColumn(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}
function addColumn(table, col, definition) {
  if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition}`);
}
addColumn('orders', 'status', "TEXT NOT NULL DEFAULT 'active'");
addColumn('orders', 'deadline', 'TEXT');
addColumn('orders', 'cancelled_at', 'TEXT');
addColumn('orders', 'cancel_reason', 'TEXT');
addColumn('orders', 'cancel_fee', 'INTEGER NOT NULL DEFAULT 0');
addColumn('orders', 'refund_amount', 'INTEGER NOT NULL DEFAULT 0');
addColumn('sessions', 'counter', 'TEXT');

db.exec(`
  CREATE TABLE IF NOT EXISTS feedback (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_id     TEXT NOT NULL REFERENCES menu_items(id),
    user_id     TEXT NOT NULL REFERENCES users(id),
    rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    UNIQUE (order_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_feedback_item ON feedback(item_id);
`);

// Orders saved before deadlines existed get one now
(function backfillDeadlines() {
  const rows = db.prepare('SELECT id, timing, collection, placed_at FROM orders WHERE deadline IS NULL').all();
  const upd = db.prepare('UPDATE orders SET deadline = ? WHERE id = ?');
  rows.forEach(r => {
    const base = r.timing === 'scheduled' && r.collection ? new Date(r.collection) : new Date(r.placed_at);
    upd.run(new Date(base.getTime() + GRACE_MINUTES * 60000).toISOString(), r.id);
  });
})();

/* ---------- password hashing (scrypt, built into Node.js) ---------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function checkPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const hash = crypto.scryptSync(String(password || ''), record.salt, 64);
  const stored = Buffer.from(record.hash, 'hex');
  return stored.length === hash.length && crypto.timingSafeEqual(hash, stored);
}

/* ---------- starting data (only inserted when the database is empty) ---------- */
const ALLERGENS = ['Gluten', 'Egg', 'Milk', 'Nuts', 'Soy', 'Legumes'];
const PAYMENTS = ['UPI (GPay / PhonePe)', 'Debit Card', 'Credit Card'];
const FEE = 10;
const STAFF_DEFAULT_PASSWORD = 'staff123';

const COUNTERS = [
  { name: 'Counter 01', category: 'Veg Snacks' },
  { name: 'Counter 02', category: 'Non-Veg Snacks' },
  { name: 'Counter 03', category: 'Dairy Products' },
  { name: 'Counter 04', category: 'Fresh Juices' },
  { name: 'Counter 05', category: 'Desserts' }
];

const STAFF_SEED = [
  { staffId: 'STF-101', name: 'Counter 01 Staff', counter: 'Counter 01' },
  { staffId: 'STF-102', name: 'Counter 03 Staff', counter: 'Counter 03' },
  { staffId: 'STF-103', name: 'Counter 04 Staff', counter: 'Counter 04' },
  { staffId: 'STF-104', name: 'Ramesh Kumar', counter: 'Counter 02' },
  { staffId: 'STF-105', name: 'Counter 05 Staff', counter: 'Counter 05' }
];

const m = (id, name, category, counter, price, ingredients, allergens, available = true) =>
  ({ id, name, category, counter, price, ingredients, allergens, available });

const MENU_SEED = [
  m('samosa', 'Vegetable Samosa', 'Veg Snacks', 'Counter 01', 20, ['Potato', 'Green peas', 'Cumin', 'Ginger', 'Wheat flour', 'Oil'], ['Gluten']),
  m('paneer-puff', 'Paneer Puff', 'Veg Snacks', 'Counter 01', 30, ['Paneer', 'Puff pastry', 'Butter', 'Spices'], ['Gluten', 'Milk']),
  m('aloo-tikki', 'Aloo Tikki', 'Veg Snacks', 'Counter 01', 25, ['Potato', 'Bread crumbs', 'Green peas', 'Spices'], ['Gluten']),
  m('veg-spring-roll', 'Veg Spring Roll', 'Veg Snacks', 'Counter 01', 40, ['Cabbage', 'Carrot', 'Noodles', 'Soy sauce'], ['Gluten', 'Soy']),
  m('cheese-corn-sandwich', 'Cheese Corn Sandwich', 'Veg Snacks', 'Counter 01', 45, ['Bread', 'Cheese', 'Sweet corn', 'Butter'], ['Gluten', 'Milk']),
  m('onion-pakora', 'Onion Pakora', 'Veg Snacks', 'Counter 01', 25, ['Onion', 'Gram flour', 'Spices'], ['Legumes']),
  m('chicken-roll', 'Chicken Roll', 'Non-Veg Snacks', 'Counter 02', 50, ['Chicken', 'Onion', 'Capsicum', 'Egg wrap', 'Spices'], ['Gluten', 'Egg']),
  m('chicken-puff', 'Chicken Puff', 'Non-Veg Snacks', 'Counter 02', 40, ['Chicken', 'Puff pastry', 'Spices'], ['Gluten', 'Egg']),
  m('chicken-nuggets', 'Chicken Nuggets', 'Non-Veg Snacks', 'Counter 02', 80, ['Chicken breast', 'Bread crumbs', 'Egg', 'Spices'], ['Gluten', 'Egg']),
  m('egg-roll', 'Egg Roll', 'Non-Veg Snacks', 'Counter 02', 35, ['Egg', 'Wrap', 'Onion', 'Spices'], ['Gluten', 'Egg']),
  m('chicken-samosa', 'Chicken Samosa', 'Non-Veg Snacks', 'Counter 02', 30, ['Minced chicken', 'Wheat flour', 'Spices'], ['Gluten']),
  m('chicken-sandwich', 'Chicken Sandwich', 'Non-Veg Snacks', 'Counter 02', 60, ['Chicken', 'Bread', 'Mayonnaise', 'Lettuce'], ['Gluten', 'Egg']),
  m('coffee', 'Hot Filter Coffee', 'Dairy Products', 'Counter 03', 20, ['Coffee decoction', 'Milk', 'Sugar'], ['Milk']),
  m('masala-tea', 'Masala Tea', 'Dairy Products', 'Counter 03', 15, ['Tea leaves', 'Milk', 'Ginger', 'Cardamom'], ['Milk']),
  m('hot-chocolate', 'Hot Chocolate', 'Dairy Products', 'Counter 03', 50, ['Cocoa', 'Milk', 'Sugar'], ['Milk']),
  m('milkshake', 'Vanilla Milkshake', 'Dairy Products', 'Counter 03', 70, ['Milk', 'Vanilla ice cream', 'Sugar'], ['Milk']),
  m('sweet-lassi', 'Sweet Lassi', 'Dairy Products', 'Counter 03', 40, ['Curd', 'Sugar', 'Cardamom'], ['Milk']),
  m('cold-coffee', 'Cold Coffee', 'Dairy Products', 'Counter 03', 55, ['Coffee', 'Milk', 'Ice cream', 'Sugar'], ['Milk']),
  m('orange-juice', 'Orange Juice', 'Fresh Juices', 'Counter 04', 35, ['Fresh oranges', 'Sugar', 'Ice'], []),
  m('watermelon-juice', 'Watermelon Juice', 'Fresh Juices', 'Counter 04', 30, ['Watermelon', 'Lemon', 'Ice'], []),
  m('pineapple-juice', 'Pineapple Juice', 'Fresh Juices', 'Counter 04', 40, ['Pineapple', 'Sugar', 'Ice'], []),
  m('sweet-lime-juice', 'Sweet Lime Juice', 'Fresh Juices', 'Counter 04', 25, ['Sweet lime', 'Sugar', 'Salt', 'Ice'], []),
  m('mixed-fruit-juice', 'Mixed Fruit Juice', 'Fresh Juices', 'Counter 04', 50, ['Apple', 'Banana', 'Orange', 'Pomegranate'], []),
  m('mango-juice', 'Mango Juice', 'Fresh Juices', 'Counter 04', 45, ['Mango pulp', 'Sugar', 'Water', 'Ice'], []),
  m('chocolate-cake', 'Chocolate Cake', 'Desserts', 'Counter 05', 60, ['Flour', 'Cocoa', 'Sugar', 'Butter', 'Eggs'], ['Gluten', 'Egg', 'Milk']),
  m('vanilla-ice-cream', 'Vanilla Ice Cream', 'Desserts', 'Counter 05', 35, ['Milk', 'Cream', 'Sugar', 'Vanilla'], ['Milk'], false),
  m('gulab-jamun', 'Gulab Jamun', 'Desserts', 'Counter 05', 30, ['Milk solids', 'Flour', 'Sugar syrup', 'Cardamom'], ['Gluten', 'Milk']),
  m('brownie', 'Chocolate Brownie', 'Desserts', 'Counter 05', 45, ['Flour', 'Dark chocolate', 'Butter', 'Eggs'], ['Gluten', 'Egg', 'Milk']),
  m('fruit-custard', 'Fruit Custard', 'Desserts', 'Counter 05', 40, ['Custard powder', 'Milk', 'Seasonal fruits'], ['Milk']),
  m('rasmalai', 'Rasmalai', 'Desserts', 'Counter 05', 35, ['Paneer', 'Milk', 'Sugar', 'Pistachio'], ['Milk', 'Nuts']),
  m('cheesecake', 'New York Cheesecake', 'Desserts', 'Counter 05', 80, ['Cream cheese', 'Biscuit base', 'Eggs', 'Sugar'], ['Gluten', 'Egg', 'Milk'])
];

// Inserts the starting menu, counters and staff accounts, only if the database is empty.
function seedIfEmpty() {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM counters').get();
  if (n > 0) return;

  db.exec('BEGIN');
  try {
    const insCounter = db.prepare('INSERT INTO counters (name, category) VALUES (?, ?)');
    COUNTERS.forEach(c => insCounter.run(c.name, c.category));

    const insItem = db.prepare(`INSERT INTO menu_items
      (id, name, category, counter, price, ingredients, allergens, available) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    MENU_SEED.forEach(i => insItem.run(i.id, i.name, i.category, i.counter, i.price,
      JSON.stringify(i.ingredients), JSON.stringify(i.allergens), i.available ? 1 : 0));

    const insStaff = db.prepare('INSERT INTO staff (staff_id, name, counter, salt, hash) VALUES (?, ?, ?, ?, ?)');
    STAFF_SEED.forEach(s => {
      const h = hashPassword(STAFF_DEFAULT_PASSWORD);
      insStaff.run(s.staffId, s.name, s.counter, h.salt, h.hash);
    });

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = {
  db, seedIfEmpty, hashPassword, checkPassword,
  ALLERGENS, PAYMENTS, FEE, COUNTERS, STAFF_DEFAULT_PASSWORD, GRACE_MINUTES, CANCEL_FEE_RATE
};
