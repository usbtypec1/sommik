import { fetch } from 'sdk';
import { acknowledge, enqueue, pending, sheetsSettings } from './store.js';

async function request(data) {
  const { sheets_url: url, sheets_secret: secret } = await sheetsSettings();
  if (!url || !secret) return null;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, ...data }),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return result.ok === true ? result : null;
  } catch {
    return null;
  }
}

export async function flush() {
  const rows = await pending();
  if (!rows.length) return [];
  const result = await request({ action: 'process', actions: rows.map(({ payload }) => JSON.parse(payload)) });
  if (!Array.isArray(result?.results) || result.results.length !== rows.length ||
      result.results.some((item, index) => item?.id !== rows[index].id || !Object.hasOwn(item, 'operation'))) return [];
  await acknowledge(rows);
  return result.results;
}

export async function submit(action) {
  await enqueue(action);
  return (await flush()).find((result) => result.id === action.id);
}

export function report(from, until, recentLimit) {
  return request({ action: 'report', from, until, recentLimit });
}
