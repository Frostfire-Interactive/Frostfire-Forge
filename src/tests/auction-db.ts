// A fake database for the auction house tests: the tables the auction house, the inventory, the purse and the mail read
// and write, kept in memory. A test file hands `run` and `transaction` to its stand-in for ../controllers/sqldatabase.

import { GuardError } from "../controllers/sqltransaction";

export type Row = Record<string, any>;

export const db = {
  tables: {} as { inventory: Row[]; currency: Row[]; mail: Row[]; equipment: Row[]; bags: Row[]; accounts: Row[]; auctions: Row[] },
  nextId: 100,
  /** Every statement sent, in order. */
  sent: [] as string[],
  /** The columns the tables already have that the schema code looks for, as "table.column". */
  columns: new Set<string>(),
  /** The MySQL indexes of the auctions table the schema code looks for. */
  indexes: new Set<string>(),
  /** The names in permission_types. */
  permissions: new Set<string>(),
  /** A statement that fails as a lost database would. */
  failing: null as ((sql: string, params: any[]) => boolean) | null,
  /** A statement of a transaction whose guard stops it, as if another change came first. */
  guardOn: null as ((sql: string) => boolean) | null,
  /** The statements, by their place in a transaction, whose guard undid it. */
  guarded: [] as number[],
};

const fold = (value: any) => String(value).toLowerCase();
export const mine = (username: string) => (row: Row) => fold(row.username) === fold(username);
const ACCOUNT = /^SELECT .+ FROM accounts WHERE username = \?$/;
const MAIL_COLUMNS = "id, recipient, sender, subject, body, items, copper, silver, gold, sent_at, expires_at, is_read, returned";
const literal = (char: string) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A LIKE pattern with `!` as its escape, as a regular expression. */
function likeOf(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "!" && index + 1 < pattern.length) source += literal(pattern[++index]);
    else if (char === "%") source += ".*";
    else if (char === "_") source += ".";
    else source += literal(char);
  }
  return new RegExp(`^${source}$`, "is");
}

function compare(a: any, op: string, b: any): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const [x, y] = typeof a === "number" || typeof b === "number" ? [Number(a), Number(b)] : [a, b];
  switch (op) {
    case "=": return x === y;
    case "<>": return x !== y;
    case "<": return x < y;
    case "<=": return x <= y;
    case ">": return x > y;
    case ">=": return x >= y;
  }
  throw new Error(`The fake database does not understand ${op}`);
}

/** The rows of the auctions table a WHERE keeps. `at` counts the values used. */
function where(clause: string | undefined, params: any[], at: { i: number }): (row: Row) => boolean {
  if (!clause) return () => true;
  const tests = clause.split(" AND ").map((part): ((row: Row) => boolean) => {
    let match = /^(\w+) (=|<>|<=|>=|<|>) \?$/.exec(part);
    if (match) {
      const value = params[at.i++];
      const [, column, op] = match;
      return (row) => compare(row[column], op, value);
    }
    match = /^(\w+) (=|<>) '(\w+)'$/.exec(part);
    if (match) {
      const [, column, op, value] = match;
      return (row) => compare(row[column], op, value);
    }
    // The sellers with a character: here each account is a character of its name.
    if (part === "seller IN (SELECT name_key FROM characters WHERE deleted_at IS NULL)") {
      return (row) => db.tables.accounts.some((account) => fold(account.username) === fold(row.seller));
    }
    if (part === "item LIKE ? ESCAPE '!'") {
      const like = likeOf(params[at.i++]);
      return (row) => like.test(row.item);
    }
    match = /^item IN \((\?(?:, \?)*)\)$/.exec(part);
    if (match) {
      const count = match[1].split("?").length - 1;
      const values = params.slice(at.i, at.i + count);
      at.i += count;
      return (row) => values.includes(row.item);
    }
    throw new Error(`The fake database does not understand the condition: ${part}`);
  });
  return (row) => tests.every((one) => one(row));
}

function auctionStatement(text: string, params: any[]): any {
  let match = /^INSERT INTO auctions \(seller, seller_id, item, quantity, price, deposit, cut, listed_at, expires_at, state\) VALUES \(\?, \?, \?, \?, \?, \?, \?, \?, \?, 'active'\)$/.exec(text);
  if (match) {
    const [seller, seller_id, item, quantity, price, deposit, cut, listed_at, expires_at] = params;
    const row = { id: db.nextId++, seller, seller_id, item, quantity, price, deposit, cut, listed_at, expires_at, state: "active", buyer: null, settled_at: null };
    db.tables.auctions.push(row);
    return { affectedRows: 1, lastInsertRowid: row.id };
  }
  match = /^UPDATE auctions SET (.+?) WHERE (.+)$/.exec(text);
  if (match) {
    const at = { i: 0 };
    const sets = match[1].split(", ").map((part) => {
      const set = /^(\w+) = (\?|'(\w+)')$/.exec(part);
      if (!set) throw new Error(`The fake database does not understand: ${part}`);
      return { column: set[1], value: set[2] === "?" ? params[at.i++] : set[3] };
    });
    const keep = where(match[2], params, at);
    const rows = db.tables.auctions.filter(keep);
    for (const row of rows) for (const { column, value } of sets) row[column] = value;
    return { affectedRows: rows.length };
  }
  // SQLite deletes no more than a LIMIT through a list of ids.
  match = /^DELETE FROM auctions WHERE id IN \(SELECT id FROM auctions WHERE (.+) LIMIT (\d+)\)$/.exec(text)
    ?? /^DELETE FROM auctions WHERE (.+?)(?: LIMIT (\d+))?$/.exec(text);
  if (match) {
    const keep = where(match[1], params, { i: 0 });
    let most = match[2] ? Number(match[2]) : Infinity;
    const before = db.tables.auctions.length;
    db.tables.auctions = db.tables.auctions.filter((row) => !(keep(row) && most-- > 0));
    return { affectedRows: before - db.tables.auctions.length };
  }
  match = /^SELECT DISTINCT seller FROM auctions WHERE (.+)$/.exec(text);
  if (match) {
    const sellers = new Set(db.tables.auctions.filter(where(match[1], params, { i: 0 })).map((row) => row.seller));
    return [...sellers].map((seller) => ({ seller }));
  }
  match = /^SELECT (.+?) FROM auctions(?: WHERE (.+?))?(?: ORDER BY (.+?))?(?: LIMIT (\d+)(?: OFFSET (\d+))?)?$/.exec(text);
  if (match) {
    const [, columns, clause, order, limit, offset] = match;
    let rows = db.tables.auctions.filter(where(clause, params, { i: 0 }));
    if (columns === "COUNT(*) AS count") return [{ count: rows.length }];
    if (order) {
      const terms = order.split(", ").map((term) => {
        const [, expression, direction] = /^(.+) (ASC|DESC)$/.exec(term)!;
        const key = expression === "price / quantity" ? (row: Row) => row.price / row.quantity : (row: Row) => row[expression];
        return { key, sign: direction === "DESC" ? -1 : 1 };
      });
      rows = rows.slice().sort((a, b) => {
        for (const { key, sign } of terms) {
          const x = key(a);
          const y = key(b);
          if (x < y) return -sign;
          if (x > y) return sign;
        }
        return 0;
      });
    }
    if (limit) rows = rows.slice(Number(offset ?? 0), Number(offset ?? 0) + Number(limit));
    return rows.map((row) => ({ ...row }));
  }
  throw new Error(`The fake database does not understand: ${text}`);
}

export function run(sql: string, params: any[] = []): any {
  const text = sql.replace(/\s+/g, " ").trim();
  db.sent.push(text);
  if (db.failing?.(text, params)) throw new Error("database gone");

  if (text.includes("INFORMATION_SCHEMA.COLUMNS")) return [{ count: db.columns.has(`${params[0]}.${params[1]}`) ? 1 : 0 }];
  if (text.includes("INFORMATION_SCHEMA.STATISTICS")) return [{ count: db.indexes.has(params[0]) ? 1 : 0 }];
  if (text.startsWith("SELECT sql FROM sqlite_master")) {
    const table = String(params[0]);
    const columns = [...db.columns].filter((one) => one.startsWith(`${table}.`)).map((one) => `, ${one.slice(table.length + 1)} INTEGER`);
    return [{ sql: `CREATE TABLE ${table} (id INTEGER${columns.join("")})` }];
  }
  let match = /^ALTER TABLE (\w+) ADD COLUMN (\w+) /.exec(text);
  if (match) {
    db.columns.add(`${match[1]}.${match[2]}`);
    return { affectedRows: 0 };
  }
  match = /^CREATE INDEX (?:IF NOT EXISTS )?(\w+) ON auctions /.exec(text);
  if (match) {
    db.indexes.add(match[1]);
    return { affectedRows: 0 };
  }
  if (/^CREATE /.test(text)) return { affectedRows: 0 };
  match = /^INSERT (?:OR )?IGNORE INTO permission_types \(name\) VALUES \('([\w.*]+)'\)$/.exec(text);
  if (match) {
    const fresh = !db.permissions.has(match[1]);
    db.permissions.add(match[1]);
    return { affectedRows: fresh ? 1 : 0 };
  }
  if (/\bauctions\b/.test(text)) return auctionStatement(text, params);

  const { tables } = db;
  if (ACCOUNT.test(text)) return tables.accounts.filter(mine(params[0])).map((row) => ({ ...row }));
  if (text === "SELECT * FROM inventory WHERE username = ?") return tables.inventory.filter(mine(params[0])).map((row) => ({ ...row }));
  if (text === "SELECT copper, silver, gold FROM currency WHERE username = ?") {
    return tables.currency.filter(mine(params[0])).map(({ copper, silver, gold }) => ({ copper, silver, gold }));
  }
  if (text === "SELECT * FROM equipment WHERE username = ?") return tables.equipment.filter(mine(params[0])).map((row) => ({ ...row }));
  if (text === "SELECT * FROM bags WHERE username = ?") return tables.bags.filter(mine(params[0])).map((row) => ({ ...row }));
  if (text === `SELECT ${MAIL_COLUMNS} FROM mail WHERE username = ? ORDER BY id`) {
    return tables.mail.filter((row) => row.recipient === params[0]).sort((a, b) => a.id - b.id).map((row) => ({ ...row }));
  }
  // Any other table (the quest log an inventory change reports to) holds nothing.
  if (text.startsWith("SELECT ")) return [];

  if (text === "INSERT IGNORE INTO inventory (username, item, quantity) VALUES (?, ?, ?)") {
    const [username, item, quantity] = params;
    const row = { id: db.nextId++, username, item, quantity: Number(quantity), equipped: 0, slot: null, bag_slot: null };
    tables.inventory.push(row);
    return { affectedRows: 1, lastInsertRowid: row.id };
  }
  if (text === "UPDATE inventory SET quantity = ? WHERE item = ? AND username = ?") {
    const [quantity, item, username] = params;
    const rows = tables.inventory.filter((row) => mine(username)(row) && fold(row.item) === fold(item) && row.quantity !== Number(quantity));
    rows.forEach((row) => { row.quantity = Number(quantity); });
    return { affectedRows: rows.length };
  }
  if (text === "DELETE FROM inventory WHERE item = ? AND username = ?") {
    const [item, username] = params;
    const before = tables.inventory.length;
    tables.inventory = tables.inventory.filter((row) => !(mine(username)(row) && fold(row.item) === fold(item)));
    return { affectedRows: before - tables.inventory.length };
  }
  if (text.startsWith("INSERT INTO currency (username, copper, silver, gold) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE")) {
    const [username, copper, silver, gold] = params;
    const row = tables.currency.find(mine(username));
    if (row) Object.assign(row, { copper, silver, gold });
    else tables.currency.push({ username, copper, silver, gold });
    return { affectedRows: row ? 2 : 1 };
  }
  if (text === "INSERT INTO mail (recipient, sender, username, recipient_id, sender_id, subject, body, items, copper, silver, gold, sent_at, expires_at, is_read, returned) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)") {
    const [recipient, sender, owner, recipient_id, subject, body, items, copper, silver, gold, sent_at, expires_at] = params;
    if (owner !== recipient || recipient_id !== recipient) throw new Error("A mail is kept by the id of its recipient");
    const row = { id: db.nextId++, recipient, sender, subject, body, items, copper, silver, gold, sent_at, expires_at, is_read: 0, returned: 1 };
    tables.mail.push(row);
    return { affectedRows: 1, lastInsertRowid: row.id };
  }
  throw new Error(`The fake database does not understand: ${text}`);
}

/** All of its statements or none. */
export async function transaction(statements: Array<{ sql: string; values?: any[]; mustChange?: boolean }>): Promise<any[]> {
  const before = structuredClone({ tables: db.tables, nextId: db.nextId });
  try {
    return statements.map((statement, index) => {
      const answer = run(statement.sql, statement.values);
      const stopped = db.guardOn?.(statement.sql.replace(/\s+/g, " ").trim()) === true;
      if (stopped || (statement.mustChange && answer.affectedRows === 0)) {
        db.guarded.push(index);
        throw new GuardError(index);
      }
      return answer;
    });
  } catch (error) {
    db.tables = before.tables;
    db.nextId = before.nextId;
    throw error;
  }
}

/** The tables as every case starts them: hero sells, ally and cara buy. */
export function resetAuctionDb(): void {
  db.sent = [];
  db.guarded = [];
  db.columns = new Set();
  db.indexes = new Set();
  db.permissions = new Set();
  db.failing = null;
  db.guardOn = null;
  db.nextId = 100;
  db.tables = {
    inventory: [
      { id: 1, username: "hero", item: "Iron Ore", quantity: 10, equipped: 0, slot: 0, bag_slot: 0 },
      { id: 2, username: "hero", item: "Iron Helmet", quantity: 1, equipped: 1, slot: null, bag_slot: null },
      { id: 3, username: "hero", item: "Sealed Letter", quantity: 1, equipped: 0, slot: 1, bag_slot: 0 },
      { id: 5, username: "hero", item: "Home Stone", quantity: 1, equipped: 0, slot: 2, bag_slot: 0 },
      { id: 6, username: "hero", item: "Bound Ring", quantity: 1, equipped: 0, slot: 3, bag_slot: 0 },
      { id: 4, username: "ally", item: "Rat Tail", quantity: 2, equipped: 0, slot: 0, bag_slot: 0 },
    ],
    currency: [
      { username: "hero", copper: 50, silver: 2, gold: 1 },
      { username: "ally", copper: 0, silver: 0, gold: 5 },
      { username: "cara", copper: 0, silver: 0, gold: 5 },
    ],
    mail: [],
    equipment: [{ id: 1, username: "hero", helmet: "Iron Helmet", weapon: null }],
    bags: [],
    accounts: [
      { id: 1, username: "hero", role: 0, guest_mode: 0 },
      { id: 2, username: "ally", role: 0, guest_mode: 0 },
      { id: 3, username: "cara", role: 0, guest_mode: 0 },
    ],
    auctions: [],
  };
}

const item = (name: string, type = "material", quality = "common") => ({ name, quality, type, description: "", icon: `${fold(name).replace(/ /g, "_")}.png`, equipment_slot: null, bag_slots: null });

/** The item definitions of the cases. */
export const auctionItems = () => [
  item("Iron Ore"), item("Rat Tail"), item("Iron Helmet", "equipment", "rare"), item("Sealed Letter", "quest"),
  { ...item("Home Stone", "consumable"), teleports_home: 1 }, { ...item("Bound Ring", "equipment"), soulbound: 1 },
];

/** A listing already in the table, listed by hero an hour before `now` with 11 hours left. */
export const storedAuction = (now: number, over: Row = {}) => {
  const hour = 3_600_000;
  const row = {
    id: db.nextId++, seller: "hero", seller_id: 1, item: "Iron Ore", quantity: 4, price: 5000, deposit: 50, cut: 5,
    listed_at: now - hour, expires_at: now + 11 * hour, state: "active", buyer: null, settled_at: null, ...over,
  };
  db.tables.auctions.push(row);
  return row;
};
