'use strict';
/*
 * Prints every table in campusbite.db so you can see the data.
 * Run:  node show-data.js            (all tables)
 *       node show-data.js orders     (one table)
 * Password hashes and session tokens are hidden.
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(path.join(__dirname, 'campusbite.db'), { readOnly: true });
const HIDDEN = ['salt', 'hash', 'token'];

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(t => t.name);
const wanted = process.argv[2] ? [process.argv[2]] : tables;

for (const name of wanted) {
  if (!tables.includes(name)) { console.log(`\nNo table called "${name}". Tables: ${tables.join(', ')}`); continue; }
  const rows = db.prepare(`SELECT * FROM ${name}`).all().map(r => {
    const out = {};
    for (const k of Object.keys(r)) if (!HIDDEN.includes(k)) out[k] = r[k];
    return out;
  });
  console.log(`\n=== ${name} (${rows.length} rows)`);
  if (rows.length) console.table(rows); else console.log('(empty)');
}
db.close();
