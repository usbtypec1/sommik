import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './google-sheets.js';

const sdk = new URL('./telegram-sdk.js', import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'sdk' || specifier === 'sdk/db') return { url: sdk.href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { harness } = await import(sdk.href);
const { parseOperation, bishkekDay, bishkekPeriod } = await import('../tgcloud/lib/input.js');
const { pendingCount } = await import('../tgcloud/lib/store.js');
const { default: onMessage } = await import('../tgcloud/handlers/message.js');
const { default: onCallback } = await import('../tgcloud/handlers/callback_query.js');

const ownerId = 100001;
const chat = { id: ownerId, type: 'private' };
const from = { id: ownerId };
const message = (id, text, date = Math.floor(Date.now() / 1000)) => ({ message_id: id, text, date, chat, from });
const button = (id, target) => ({ id, data: 'undo:tg:' + target, message: message(90, ''), from });

function online(payload) {
  return { ok: true, json: async () => harness.google.request(payload) };
}

beforeEach(() => {
  harness.database?.close();
  harness.database = new DatabaseSync(':memory:');
  harness.database.exec(`
    CREATE TABLE outbox (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO settings VALUES ('sheets_url','https://example.com/exec'), ('sheets_secret','secret'), ('chat_ids','[100001,100002]');
  `);
  harness.google = setup();
  harness.requests = [];
  harness.messages = [];
  harness.respond = online;
});

test('parses amount positions, decimal amounts and income with a required note', () => {
  assert.deepEqual(parseOperation('180 кофе'), parseOperation('кофе 180'));
  assert.deepEqual(parseOperation('245,50 такси'), { amount_minor: 24550, note: 'такси', type: 'Expense' });
  assert.deepEqual(parseOperation('+35000 зарплата'), { amount_minor: 3500000, note: 'зарплата', type: 'Income' });
  assert.equal(parseOperation('обед ×2 180').note, 'обед ×2');
  for (const input of ['180', '2 кофе 180', '0 кофе', '-2 кофе', '1.003 кофе', '180  ', '999999999999999999 кофе']) {
    assert.ok(parseOperation(input).error);
  }
});

test('uses midnight in Bishkek', () => {
  const midnight = Date.parse('2026-12-03T18:00:00Z') / 1000;
  assert.equal(bishkekDay(midnight - 1)[1], midnight);
  assert.equal(bishkekDay(midnight)[0], midnight);
});

test('Bishkek week starts on Monday and month boundaries handle leap years and December', () => {
  const seconds = (date) => Date.parse(date) / 1000;
  const monday = seconds('2026-11-29T18:00:00Z');
  const nextMonday = seconds('2026-12-06T18:00:00Z');
  assert.equal(bishkekPeriod('/week', monday - 1)[1], monday);
  assert.deepEqual(bishkekPeriod('/week', monday), [monday, nextMonday]);
  assert.deepEqual(bishkekPeriod('/month', seconds('2028-02-29T12:00:00Z')), [
    seconds('2028-01-31T18:00:00Z'), seconds('2028-02-29T18:00:00Z'),
  ]);
  assert.deepEqual(bishkekPeriod('/month', seconds('2026-12-07T12:00:00Z')), [
    seconds('2026-11-30T18:00:00Z'), seconds('2026-12-31T18:00:00Z'),
  ]);
});

function dime(number, date, minor) {
  return {
    id: 'dime:' + 'a'.repeat(64) + ':' + number, occurred_at: Math.floor(Date.parse(date) / 1000),
    note: 'история', amount_minor: minor, type: 'Expense', category: 'Eating Out',
    source: 'Dime', currency: 'KGS', account: 'Main', version: 1,
  };
}

test('reports calendar periods using Google Sheets, includes Dime and sees changes directly in Sheets', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T12:00:00+06:00') });
  harness.google.post([
    dime(1, '2026-12-06T17:59:59Z', 10000),
    dime(2, '2026-12-06T18:00:00Z', 25000),
    dime(3, '2026-11-30T17:59:59Z', 50000),
  ]);
  await onMessage(message(1, '+900 зарплата'));
  await onMessage(message(2, '800 покупки'));
  await onCallback(button('test', 2));

  await onMessage(message(3, '/week'));
  assert.equal(harness.messages.at(-1).text,
    'Неделя · 07.12.2026 — 13.12.2026\nРасходы: 250 сом\nДоходы: 900 сом\nРазница: +650 сом\nОпераций: 2');
  harness.google.rows[1][2] = 300;
  await onMessage(message(4, '/month'));
  assert.equal(harness.messages.at(-1).text,
    'Месяц · 01.12.2026 — 31.12.2026\nРасходы: 400 сом\nДоходы: 900 сом\nРазница: +500 сом\nОпераций: 3');
  assert.equal(await pendingCount(), 0);
});

test('requires both owner and private chat on each entry point', async () => {
  await onMessage({ ...message(1, '180 кофе'), chat: { ...chat, type: 'group' } });
  await onMessage({ ...message(2, '180 кофе'), from: { id: 10 } });
  await onMessage({ ...message(3, '180 кофе'), chat: { ...chat, id: 10 } });
  await onCallback({ ...button('a', 1), from: { id: 10 } });
  await onCallback({ ...button('b', 1), message: undefined });
  assert.equal(await pendingCount(), 0);
  assert.deepEqual(harness.requests, []);
  assert.deepEqual(harness.messages, []);
});

test('a new installation accepts no messages until chat access is configured', async () => {
  harness.database.exec("DELETE FROM settings WHERE key = 'chat_ids'");
  await onMessage(message(1, '180 кофе'));
  await onCallback(button('unconfigured', 1));
  assert.equal(await pendingCount(), 0);
  assert.deepEqual(harness.requests, []);
  assert.deepEqual(harness.messages, []);
});

test('allowed chats share reports, keep distinct message IDs and can only undo their own entries', async () => {
  const secondId = 100002;
  const secondChat = { id: secondId, type: 'private' };
  const secondFrom = { id: secondId };
  const second = (id, text) => ({ ...message(id, text), chat: secondChat, from: secondFrom });
  await onMessage(message(1, '180 кофе'));
  await onMessage(second(1, '250 ужин'));
  assert.deepEqual(harness.google.rows.map((row) => row[9]), ['tg:1', 'tg:100002:1']);

  await onMessage(second(2, '/today'));
  assert.equal(harness.messages.at(-1).chat_id, secondId);
  assert.match(harness.messages.at(-1).text, /Расходы: 430 сом/);
  await onCallback({ ...button('other', 1), message: second(90, ''), from: secondFrom });
  const forged = harness.google.request({ secret: 'secret', action: 'process',
    actions: [{ kind: 'undo', id: 'callback:100002:other', target: 'tg:1' }] });
  assert.equal(forged.ok, false);
  assert.deepEqual(harness.google.rows.map((row) => row[8]), ['Активна', 'Активна']);

  await onMessage(second(3, '/undo'));
  assert.deepEqual(harness.google.rows.map((row) => row[8]), ['Активна', 'Отменена']);
  await onMessage(message(3, '/undo'));
  assert.deepEqual(harness.google.rows.map((row) => row[8]), ['Отменена', 'Отменена']);
});

test('acknowledged writes leave the outbox and repeating undo cannot cancel a second operation', async () => {
  await onMessage(message(1, '180 кофе'));
  await onMessage(message(2, '250 ужин'));
  await onMessage(message(3, '300 такси'));
  await onMessage(message(1, '180 кофе'));
  assert.equal(harness.google.rows.length, 3);
  assert.equal(await pendingCount(), 0);
  await onCallback(button('a', 1));
  await onMessage(message(4, '/undo'));
  await onMessage(message(4, '/undo'));
  await onMessage(message(5, '/today'));
  assert.deepEqual(harness.google.rows.map((row) => row[8]), ['Отменена', 'Активна', 'Отменена']);
  assert.match(harness.messages.at(-1).text, /Расходы: 250 сом/);
  assert.equal(await pendingCount(), 0);
});

test('quick dates, calendar and exact mobile entry edit one row and move it to the selected report', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T12:00:00+06:00') });
  await onMessage(message(17, '180 кофе'));
  const tap = (id, data) => onCallback({ id, data, message: message(90, ''), from });
  const receipt = harness.messages.at(-1);
  assert.match(receipt.text, /03\.12\.2026 · 12:00/);

  await tap('menu', receipt.reply_markup.inline_keyboard[0][1].callback_data);
  const keyboard = harness.messages.at(-1).reply_markup.inline_keyboard;
  const yesterday = keyboard[0].find(({ text }) => text === 'Вчера');
  const calendar = keyboard[1].find(({ text }) => text === 'Календарь');
  await tap('calendar', calendar.callback_data);
  assert.ok(harness.messages.at(-1).reply_markup.inline_keyboard.flat().find(({ text }) => text === '31'));
  await tap('yesterday', yesterday.callback_data);
  assert.equal(harness.google.rows.length, 1);
  assert.equal(harness.google.rows[0][12], true);
  assert.equal(harness.google.dateFormats.get('2:1'), 'yyyy-mm-dd');
  assert.match(harness.messages.at(-1).text, /02\.12\.2026$/);

  await onMessage(message(18, '/today'));
  assert.match(harness.messages.at(-1).text, /Расходы: 0 сом/);
  await tap('time', 'dt:tg:17:t:20261202');
  const prompt = harness.messages.at(-1);
  assert.equal(prompt.reply_markup.force_reply, true);
  await onMessage({
    ...message(19, '19:37'), reply_to_message: { text: prompt.text, from: { id: 9999000, is_bot: true } },
  });
  assert.equal(harness.google.rows[0][12], false);
  assert.equal(harness.google.dateFormats.get('2:1'), 'yyyy-mm-dd hh:mm:ss');
  assert.match(harness.messages.at(-1).text, /02\.12\.2026 19:37/);
  await tap('yesterday', yesterday.callback_data);
  assert.equal(harness.google.rows[0][12], false);
  assert.equal(harness.google.rows.length, 1);
  assert.equal(await pendingCount(), 0);
});

test('date changes respect chat ownership and cannot restore a canceled operation', async () => {
  await onMessage(message(12, '100 кофе'));
  await onCallback({ id: 'foreign-date', data: 'dt:tg:12:d:20261202', message: {
    ...message(90, ''), chat: { id: 100002, type: 'private' },
  }, from: { id: 100002 } });
  assert.equal(harness.google.receipts.length, 0);
  harness.google.rows[0][3] = 'Eating Out';
  await onCallback({ id: 'clock', data: 'dt:tg:12:s:20261202:0945', message: message(90, ''), from });
  assert.match(harness.messages.at(-1).text, /02\.12\.2026 · 09:45/);
  assert.equal(harness.google.rows[0][3], 'Eating Out');
  await onCallback(button('cancel', 12));
  const before = harness.google.rows[0][0];
  await onCallback({ id: 'late-date', data: 'dt:tg:12:d:20261203', message: message(90, ''), from });
  assert.equal(harness.google.rows[0][8], 'Отменена');
  assert.equal(harness.google.rows[0][0], before);
});

test('an empty undo remains consumed after late delivery of an earlier operation', async () => {
  await onMessage(message(10, '/undo'));
  await onMessage(message(8, '120 кофе'));
  await onMessage(message(10, '/undo'));
  assert.equal(harness.google.rows[0][8], 'Активна');
  assert.equal(harness.messages.at(-1).text, 'Нечего отменять.');
});

test('lost acknowledgments and an offline undo are replayed in order', async () => {
  harness.respond = (payload) => {
    harness.google.request(payload);
    return { ok: false };
  };
  await onMessage(message(1, '180 кофе'));
  assert.equal(await pendingCount(), 1);
  assert.equal(harness.google.rows.length, 1);
  harness.respond = () => { throw new Error('offline'); };
  await onMessage(message(2, '/undo'));
  await onMessage(message(3, '/today'));
  assert.equal(await pendingCount(), 2);
  assert.match(harness.messages.at(-1).text, /Не удалось получить отчёт/);
  harness.respond = online;
  await onMessage(message(4, '/today'));
  assert.equal(await pendingCount(), 0);
  assert.equal(harness.google.rows.length, 1);
  assert.equal(harness.google.rows[0][8], 'Отменена');
  assert.match(harness.messages.at(-1).text, /Расходы: 0 сом/);
});

test('imported undo receipts are idempotent after migration', async () => {
  await onMessage(message(1, '180 кофе'));
  await onMessage(message(2, '300 такси'));
  harness.google.rows[0][8] = 'Отменена';
  harness.google.rows[0][10] = 2;

  const payload = { secret: 'secret', action: 'legacy_undos', actions: [{ id: 'message:3', target: 'tg:1' }] };
  assert.equal(harness.google.request(payload).ok, true);
  assert.equal(harness.google.request(payload).ok, true);
  await onMessage(message(3, '/undo'));
  assert.equal(harness.google.receipts.length, 1);
  assert.equal(harness.google.rows[1][8], 'Активна');
});

test('undo leaves Dime and newer messages untouched', async () => {
  harness.google.post([dime(1, new Date().toISOString(), 10000)]);
  await onMessage(message(3, '300 такси'));
  await onMessage(message(2, '/undo'));
  await onCallback(button('a', 100));
  await onMessage(message(4, '/today'));
  assert.match(harness.messages.at(-1).text, /Расходы: 400 сом/);
});
