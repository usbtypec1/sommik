import { db } from 'sdk';
import { sql } from 'sdk/db';

export async function enqueue(action) {
  await db.run(sql`INSERT INTO outbox (id, payload) VALUES (${action.id}, ${JSON.stringify(action)})
    ON CONFLICT(id) DO NOTHING`);
}

export function pending() {
  return db.all(sql`SELECT sequence, id, payload FROM outbox ORDER BY sequence LIMIT 25`);
}

export async function pendingCount() {
  const row = await db.get(sql`SELECT count(*) AS count FROM outbox`);
  return row.count;
}

export async function acknowledge(rows) {
  // Match the queue sequence as well as the action so an older response cannot
  // remove a freshly enqueued retry of the same action.
  const sequences = JSON.stringify(rows.map((row) => row.sequence));
  await db.run(sql`DELETE FROM outbox WHERE sequence IN (SELECT value FROM json_each(${sequences}))`);
}

export async function sheetsSettings() {
  const rows = await db.all(sql`SELECT key, value FROM settings WHERE key IN ('sheets_url', 'sheets_secret')`);
  return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
}
