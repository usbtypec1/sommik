import { db } from 'sdk';

export async function authorizedNamespace(chat, sender) {
  if (chat?.type !== 'private' || !Number.isSafeInteger(chat.id) || chat.id !== sender?.id) return null;
  const setting = await db.get("SELECT value FROM settings WHERE key = 'chat_ids'");
  if (!setting) return null;

  let ids;
  try {
    ids = JSON.parse(setting.value);
  } catch {
    return null;
  }
  if (!Array.isArray(ids) || !ids.includes(chat.id)) return null;
  // The first chat retains the historical tg:<message_id> keys.
  return chat.id === ids[0] ? '' : chat.id + ':';
}

export function ownsOperation(id, namespace) {
  const prefix = 'tg:' + namespace;
  return typeof id === 'string' && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length));
}
