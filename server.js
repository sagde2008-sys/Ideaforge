'use strict';
/*
 * CampusBite backend (Node.js + Express + SQLite)
 * Run:  npm install   then   npm start   then open http://localhost:3000
 * Requires Node.js 22.13 or newer.
 */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const {
  db, seedIfEmpty, hashPassword, checkPassword,
  ALLERGENS, PAYMENTS, FEE, COUNTERS, GRACE_MINUTES, CANCEL_FEE_RATE
} = require('./db');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const GRACE_MS = GRACE_MINUTES * 60 * 1000;

seedIfEmpty();

/* ---------- helpers ---------- */
const fail = (res, msg, code = 400) => res.status(code).json({ error: msg });
const normReg = r => String(r || '').trim().toUpperCase();
const now = () => new Date().toISOString();
const categoryOf = counter => (COUNTERS.find(c => c.name === counter) || {}).category || '';
const tokenFrom = req => (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');

function cleanAllergens(list) {
  if (!Array.isArray(list)) return null;
  return [...new Set(list.filter(a => ALLERGENS.includes(a)))];
}

// Average rating per menu item
function ratingMap() {
  const map = {};
  db.prepare('SELECT item_id, AVG(rating) AS avg, COUNT(*) AS n FROM feedback GROUP BY item_id').all()
    .forEach(r => { map[r.item_id] = { avg: Math.round(r.avg * 10) / 10, n: r.n }; });
  return map;
}

function menuView(row, allergens, rating) {
  const itemAllergens = JSON.parse(row.allergens);
  return {
    id: row.id, name: row.name, category: row.category, counter: row.counter, price: row.price,
    ingredients: JSON.parse(row.ingredients), allergens: itemAllergens, available: !!row.available,
    conflicts: itemAllergens.filter(a => allergens.includes(a)),
    avgRating: rating ? rating.avg : null,
    reviews: rating ? rating.n : 0
  };
}

// Menu sorted by highest rating first; items without ratings go last (by name)
function sortedMenu(allergens = []) {
  const ratings = ratingMap();
  return db.prepare('SELECT * FROM menu_items ORDER BY rowid').all()
    .map(r => menuView(r, allergens, ratings[r.id]))
    .sort((a, b) => {
      if (a.avgRating != null && b.avgRating != null) {
        return (b.avgRating - a.avgRating) || (b.reviews - a.reviews) || a.name.localeCompare(b.name);
      }
      if (a.avgRating != null) return -1;
      if (b.avgRating != null) return 1;
      return a.name.localeCompare(b.name);
    });
}

function userView(row) {
  return { id: row.id, name: row.name, reg: row.reg, allergens: JSON.parse(row.allergens) };
}

function avoidList(allergens) {
  return sortedMenu(allergens)
    .filter(i => i.conflicts.length)
    .map(i => ({ id: i.id, name: i.name, counter: i.counter, contains: i.conflicts }));
}

function createSession(subjectId, role, counter = null) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, subject_id, role, created_at, counter) VALUES (?, ?, ?, ?, ?)')
    .run(token, subjectId, role, now(), counter);
  return token;
}

function sessionFrom(req) {
  const t = tokenFrom(req);
  return t ? db.prepare('SELECT * FROM sessions WHERE token = ?').get(t) : undefined;
}

function requireAuth(role) {
  return (req, res, next) => {
    const session = sessionFrom(req);
    if (!session || session.role !== role) return res.status(401).json({ error: 'Please sign in again.' });
    if (role === 'student') {
      const row = db.prepare('SELECT * FROM users WHERE id = ?').get(session.subject_id);
      if (!row) return res.status(401).json({ error: 'Please sign in again.' });
      req.user = userView(row);
    } else {
      const row = db.prepare('SELECT * FROM staff WHERE staff_id = ?').get(session.subject_id);
      if (!row || !session.counter) return res.status(401).json({ error: 'Please sign in again.' });
      // The counter is the one the staff member chose at sign-in
      req.staff = { staffId: row.staff_id, name: row.name, counter: session.counter };
    }
    next();
  };
}

/* ---------- tokens: a new unique number for every counter in every order ---------- */
function nextTokens(count) {
  const base = db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(token, 4) AS INTEGER)), 2047) AS m FROM order_counters").get().m;
  return Array.from({ length: count }, (_, i) => 'CB-' + (base + 1 + i));
}

/* ---------- cancellation ---------- */
function cancelOrder(orderId, reason, feeRate) {
  const o = db.prepare('SELECT total FROM orders WHERE id = ?').get(orderId);
  const fee = Math.round(o.total * feeRate);
  db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?,
              cancel_fee = ?, refund_amount = ? WHERE id = ?`)
    .run(now(), reason, fee, o.total - fee, orderId);
}

// Cancel every active order whose 15-minute deadline has passed and that is not fully collected
function sweepExpired() {
  const due = db.prepare("SELECT id FROM orders WHERE status = 'active' AND deadline <= ?").all(now());
  due.forEach(o => {
    const open = db.prepare(`SELECT COUNT(*) AS n FROM order_counters
                             WHERE order_id = ? AND status NOT IN ('collected', 'rejected')`).get(o.id).n;
    if (open > 0) cancelOrder(o.id, `Not collected within ${GRACE_MINUTES} minutes`, CANCEL_FEE_RATE);
  });
}

/* ---------- order views ---------- */
function orderView(o) {
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(o.id)
    .map(i => ({ id: i.item_id, name: i.name, price: i.price, qty: i.qty, counter: i.counter, category: i.category }));
  const tokens = {}, status = {};
  db.prepare('SELECT counter, token, status FROM order_counters WHERE order_id = ?').all(o.id)
    .forEach(c => { tokens[c.counter] = c.token; status[c.counter] = c.status; });
  const values = Object.values(status);
  const rated = db.prepare('SELECT item_id, rating FROM feedback WHERE order_id = ?').all(o.id);
  const cancelled = o.status === 'cancelled';
  return {
    id: o.id, userId: o.user_id, placedAt: o.placed_at,
    student: { name: o.student_name, reg: o.student_reg },
    orderType: o.order_type, people: o.people, timing: o.timing, collection: o.collection,
    payment: o.payment, paymentStatus: 'Paid', items,
    subtotal: o.subtotal, fee: o.fee, total: o.total,
    tokens, status,
    deadline: o.deadline,
    cancelled, cancelReason: o.cancel_reason, cancelledAt: o.cancelled_at,
    cancelFee: o.cancel_fee, refundAmount: o.refund_amount,
    canCancel: !cancelled && values.every(s => ['pending', 'preparing', 'rejected'].includes(s)),
    allCollected: values.length > 0 && values.every(s => s === 'collected'),
    ratedItems: rated.map(r => ({ itemId: r.item_id, rating: r.rating }))
  };
}

function staffView(o, counter) {
  const c = db.prepare('SELECT token, status FROM order_counters WHERE order_id = ? AND counter = ?').get(o.id, counter);
  const items = db.prepare('SELECT name, qty, price FROM order_items WHERE order_id = ? AND counter = ?').all(o.id, counter);
  return {
    id: o.id, token: c.token,
    student: { name: o.student_name, reg: o.student_reg },
    orderType: o.order_type, people: o.people, timing: o.timing, collection: o.collection,
    payment: o.payment,
    items: items.map(i => ({ name: i.name, qty: i.qty })),
    amount: items.reduce((n, i) => n + i.qty * i.price, 0),
    status: o.status === 'cancelled' ? 'cancelled' : c.status,
    placedAt: o.placed_at
  };
}

const TRANSITIONS = {
  accept: { from: 'pending', to: 'preparing' },
  reject: { from: 'pending', to: 'rejected' },
  ready: { from: 'preparing', to: 'ready' },
  collected: { from: 'ready', to: 'collected' }
};

/* ---------- app ---------- */
const app = express();
app.use(express.json());
app.use(express.static(PUBLIC_DIR));
app.use('/api', (req, res, next) => { sweepExpired(); next(); });
setInterval(sweepExpired, 30 * 1000);

app.get('/api/health', (req, res) => res.json({ ok: true, database: 'sqlite' }));

// Menu: sorted by highest rating. Signed-in students see which items contain their allergens.
app.get('/api/menu', (req, res) => {
  const session = sessionFrom(req);
  let allergens = [];
  if (session && session.role === 'student') {
    const u = db.prepare('SELECT allergens FROM users WHERE id = ?').get(session.subject_id);
    if (u) allergens = JSON.parse(u.allergens);
  }
  res.json({ counters: COUNTERS, items: sortedMenu(allergens) });
});

// Student accounts
app.post('/api/auth/signup', (req, res) => {
  const { name, reg, password, allergens } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanReg = normReg(reg);
  if (!cleanName || !cleanReg) return fail(res, 'Please enter your name and registration number.');
  if (String(password || '').length < 6) return fail(res, 'Password must be at least 6 characters.');
  const list = cleanAllergens(allergens);
  if (!list) return fail(res, 'Please tell us your allergens, or choose "I have no food allergies".');
  if (db.prepare('SELECT 1 FROM users WHERE reg = ?').get(cleanReg)) {
    return fail(res, 'An account with this registration number already exists.', 409);
  }
  const id = crypto.randomUUID();
  const h = hashPassword(password);
  db.prepare('INSERT INTO users (id, name, reg, allergens, salt, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, cleanName, cleanReg, JSON.stringify(list), h.salt, h.hash, now());
  const user = userView(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  res.status(201).json({ token: createSession(id, 'student'), user, avoid: avoidList(user.allergens) });
});

app.post('/api/auth/login', (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE reg = ?').get(normReg(req.body && req.body.reg));
  if (!row || !checkPassword(req.body && req.body.password, row)) {
    return fail(res, 'Registration number or password is incorrect.', 401);
  }
  const user = userView(row);
  res.json({ token: createSession(row.id, 'student'), user, avoid: avoidList(user.allergens) });
});

app.post('/api/auth/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenFrom(req));
  res.json({ ok: true });
});

app.get('/api/me', requireAuth('student'), (req, res) => {
  res.json({ user: req.user, avoid: avoidList(req.user.allergens) });
});

// Staff accounts
app.post('/api/staff/login', (req, res) => {
  const id = String((req.body && req.body.staffId) || '').trim().toUpperCase();
  const counter = String((req.body && req.body.counter) || '');
  const s = db.prepare('SELECT * FROM staff WHERE staff_id = ?').get(id);
  if (!s || !checkPassword(req.body && req.body.password, s)) {
    return fail(res, 'Staff ID or password is incorrect.', 401);
  }
  if (!COUNTERS.some(c => c.name === counter)) return fail(res, 'Please choose your counter.');
  res.json({
    token: createSession(s.staff_id, 'staff', counter),
    staff: { staffId: s.staff_id, name: s.name, counter, category: categoryOf(counter) }
  });
});

// Student: place an order
app.post('/api/orders', requireAuth('student'), (req, res) => {
  const user = req.user;
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) return fail(res, 'Your cart is empty.');
  if (!PAYMENTS.includes(body.payment)) return fail(res, 'Please choose a payment method.');
  if (!['individual', 'group'].includes(body.orderType)) return fail(res, 'Please choose individual or group order.');
  if (!['immediate', 'scheduled'].includes(body.timing)) return fail(res, 'Please choose a collection timing.');

  const people = body.orderType === 'group' ? Math.min(Math.max(parseInt(body.people, 10) || 2, 2), 6) : 1;

  let collection = null;
  if (body.timing === 'scheduled') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || !/^\d{2}:\d{2}$/.test(body.time || '')) {
      return fail(res, 'Please choose a collection date and time.');
    }
    collection = new Date(`${body.date}T${body.time}:00`);
    if (isNaN(collection) || collection < new Date()) return fail(res, 'Collection time must be in the future.');
  }

  // Prices and availability always come from the database
  const getItem = db.prepare('SELECT * FROM menu_items WHERE id = ?');
  const lines = [];
  for (const l of items) {
    const row = getItem.get(String(l.id));
    if (!row) return fail(res, 'An item in your cart no longer exists. Please refresh the menu.');
    if (!row.available) return fail(res, `${row.name} is sold out. Please remove it from your cart.`);
    const qty = Math.min(Math.max(parseInt(l.qty, 10) || 1, 1), 20);
    lines.push({ id: row.id, name: row.name, price: row.price, qty, counter: row.counter, category: row.category,
                 allergens: JSON.parse(row.allergens) });
  }

  const conflicts = lines.filter(l => l.allergens.some(a => user.allergens.includes(a)));
  if (conflicts.length) {
    return fail(res, `These items contain your allergens: ${conflicts.map(c => c.name).join(', ')}. Please remove them from your cart.`);
  }

  const last = db.prepare("SELECT COALESCE(MAX(CAST(SUBSTR(id, 5) AS INTEGER)), 1000) AS m FROM orders").get().m;
  const orderId = 'ORD-' + (last + 1);
  const placed = new Date();
  const deadline = new Date((collection || placed).getTime() + GRACE_MS);
  const subtotal = lines.reduce((n, l) => n + l.price * l.qty, 0);
  const counters = [...new Set(lines.map(l => l.counter))];
  const tokens = nextTokens(counters.length);

  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO orders (id, user_id, student_name, student_reg, order_type, people, timing,
                collection, payment, subtotal, fee, total, placed_at, status, deadline)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`)
      .run(orderId, user.id, user.name, user.reg, body.orderType, people, body.timing,
           collection ? collection.toISOString() : null, body.payment, subtotal, FEE, subtotal + FEE,
           placed.toISOString(), deadline.toISOString());

    const insItem = db.prepare('INSERT INTO order_items (order_id, item_id, name, price, qty, counter, category) VALUES (?, ?, ?, ?, ?, ?, ?)');
    lines.forEach(l => insItem.run(orderId, l.id, l.name, l.price, l.qty, l.counter, l.category));

    const insCounter = db.prepare("INSERT INTO order_counters (order_id, counter, token, status) VALUES (?, ?, ?, 'pending')");
    counters.forEach((c, i) => insCounter.run(orderId, c, tokens[i]));

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, 'Could not save your order. Please try again.', 500);
  }
  res.status(201).json(orderView(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId)));
});

// Student: own orders
app.get('/api/orders/mine', requireAuth('student'), (req, res) => {
  const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC').all(req.user.id);
  res.json(rows.map(orderView));
});

app.get('/api/orders/:id', requireAuth('student'), (req, res) => {
  const row = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) return fail(res, 'Order not found.', 404);
  res.json(orderView(row));
});

// Student: cancel (10% fee) while the food is not yet ready
app.post('/api/orders/:id/cancel', requireAuth('student'), (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!o) return fail(res, 'Order not found.', 404);
  if (o.status === 'cancelled') return fail(res, 'This order is already cancelled.', 409);
  const ready = db.prepare("SELECT 1 FROM order_counters WHERE order_id = ? AND status IN ('ready', 'collected') LIMIT 1").get(o.id);
  if (ready) return fail(res, 'Your food is already ready or collected, so this order can no longer be cancelled.', 409);
  cancelOrder(o.id, 'Cancelled by student', CANCEL_FEE_RATE);
  res.json(orderView(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id)));
});

// Student: rate items after they are collected
app.post('/api/orders/:id/feedback', requireAuth('student'), (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!o) return fail(res, 'Order not found.', 404);
  if (o.status === 'cancelled') return fail(res, 'Cancelled orders cannot be rated.', 409);
  const counterStatuses = db.prepare('SELECT status FROM order_counters WHERE order_id = ?').all(o.id).map(c => c.status);
  if (!counterStatuses.length || !counterStatuses.every(s => s === 'collected' || s === 'rejected')) {
    return fail(res, 'You can rate your food after it is collected.', 409);
  }

  const collectable = new Set(db.prepare(`SELECT oi.item_id FROM order_items oi
    JOIN order_counters oc ON oc.order_id = oi.order_id AND oc.counter = oi.counter
    WHERE oi.order_id = ? AND oc.status = 'collected'`).all(o.id).map(r => r.item_id));
  const already = new Set(db.prepare('SELECT item_id FROM feedback WHERE order_id = ?').all(o.id).map(r => r.item_id));

  const ratings = (Array.isArray(req.body && req.body.ratings) ? req.body.ratings : [])
    .map(r => ({ itemId: String(r.itemId), rating: Number(r.rating), comment: String(r.comment || '').trim().slice(0, 300) }))
    .filter(r => collectable.has(r.itemId) && !already.has(r.itemId) && Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5);
  if (!ratings.length) return fail(res, 'Please give a rating (1 to 5 stars) for at least one item.');

  db.exec('BEGIN');
  try {
    const ins = db.prepare('INSERT INTO feedback (order_id, item_id, user_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    ratings.forEach(r => ins.run(o.id, r.itemId, req.user.id, r.rating, r.comment, now()));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return fail(res, 'Could not save your feedback. Please try again.', 500);
  }
  res.json(orderView(o));
});

// Staff: orders for their counter
app.get('/api/staff/orders', requireAuth('staff'), (req, res) => {
  const rows = db.prepare(`SELECT DISTINCT o.* FROM orders o
                           JOIN order_counters c ON c.order_id = o.id
                           WHERE c.counter = ? ORDER BY o.placed_at DESC`).all(req.staff.counter);
  res.json(rows.map(o => staffView(o, req.staff.counter)));
});

// Staff: accept / reject / ready / collected
app.patch('/api/staff/orders/:id', requireAuth('staff'), (req, res) => {
  const counter = req.staff.counter;
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  const cur = order && db.prepare('SELECT status FROM order_counters WHERE order_id = ? AND counter = ?').get(order.id, counter);
  if (!cur) return fail(res, 'Order not found.', 404);
  if (order.status === 'cancelled') return fail(res, 'This order was cancelled.', 409);

  const step = TRANSITIONS[req.body && req.body.action];
  if (!step) return fail(res, 'Unknown action.');
  if (cur.status !== step.from) return fail(res, `This order is already ${cur.status}.`, 409);

  db.prepare('UPDATE order_counters SET status = ? WHERE order_id = ? AND counter = ?').run(step.to, order.id, counter);

  // If every counter in the order rejected it, the whole order is cancelled with no fee
  const open = db.prepare("SELECT COUNT(*) AS n FROM order_counters WHERE order_id = ? AND status <> 'rejected'").get(order.id).n;
  if (open === 0) cancelOrder(order.id, 'Rejected by the counter', 0);

  res.json(staffView(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id), counter));
});

app.use('/api', (req, res) => fail(res, 'Not found.', 404));
app.use((err, req, res, next) => fail(res, 'Invalid request.'));

app.listen(PORT, () => console.log(`CampusBite running at http://localhost:${PORT} (database: campusbite.db)`));
