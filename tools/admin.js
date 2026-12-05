import { db, fetch } from 'sdk';
import { sql } from 'sdk/db';

async function checkSheets(url, secret) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, action: 'report', from: 0, until: 1, recentLimit: 0 }),
  });
  return response.ok && (await response.json()).ok === true;
}

export default async function () {
  const rows = await db.all("SELECT key, value FROM settings WHERE key IN ('sheets_url', 'sheets_secret', 'chat_ids')");
  const settings = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  const currentChatIds = JSON.parse(settings.chat_ids || '[]');
  if (input.action === 'verify') {
    if (!currentChatIds.length || !settings.sheets_url || !settings.sheets_secret ||
        !(await checkSheets(settings.sheets_url, settings.sheets_secret))) return;
    const { count } = await db.get('SELECT count(*) AS count FROM outbox');
    console.log('sommik:verify:' + currentChatIds.length + ':' + count);
    return;
  }

  if (currentChatIds.length && currentChatIds[0] !== input.chatIds[0]) {
    console.log('sommik:primary-chat-conflict');
    return;
  }
  if (!(await checkSheets(input.url, input.secret))) return;
  await db.run(sql`INSERT INTO settings (key, value) VALUES
    ('sheets_url', ${input.url}), ('sheets_secret', ${input.secret}), ('chat_ids', ${JSON.stringify(input.chatIds)})
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  console.log('sommik:configured');
}
