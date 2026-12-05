import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './google-sheets.js';

const purchase = (number, note, version = 1) => ({
  id: 'tg:' + number, occurred_at: 1796216000, note, amount_minor: 18000,
  type: 'Expense', currency: 'KGS', account: 'Main', source: 'Telegram', version,
});
const dime = (number, note) => ({
  ...purchase(number, note), source: 'Dime', id: 'dime:' + 'a'.repeat(64) + ':' + number, category: 'Eating Out',
});
const modelReply = (labels) => ({
  getResponseCode: () => 200,
  getContentText: () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(labels) }] } }] }),
});

test('checks the secret and prevents stale deliveries from restoring cancellations', () => {
  const app = setup();
  assert.equal(app.post([purchase(1, '=1+1')], 'wrong').ok, false);
  assert.equal(app.post([purchase(1, '=1+1', 2)]).ok, true);
  assert.equal(app.post([purchase(1, '=1+1')]).ok, true);
  assert.equal(app.rows.length, 1);
  assert.equal(app.rows[0][1], '=1+1');
  assert.equal(app.rows[0][8], 'Отменена');
  assert.equal(app.rows[0][10], 2);
  assert.equal(app.writes.length, 1);
});

test('imports and validates original Dime fields idempotently', () => {
  const app = setup();
  const batch = [dime(1, 'кофе'), dime(2, 'кофе')];
  assert.equal(app.post(batch).count, 2);
  assert.equal(app.post(batch).count, 2);
  assert.equal(app.rows.length, 2);
  assert.equal(app.rows[0][3], 'Eating Out');
  assert.equal(app.post([{ ...batch[0], amount_minor: 20000 }]).ok, false);
});

test('classifies from Dime and from model, skips canceled during API call and validates labels', () => {
  let modelCalls = 0;
  const app = setup((payload) => {
    modelCalls++;
    const sent = JSON.parse(payload.contents[0].parts[0].text);
    assert.deepEqual(Object.keys(sent[0]).sort(), ['id', 'note', 'type']);
    app.post([purchase(4, 'билет', 2)]);
    if (modelCalls === 2) return modelReply([{ id: 0, category: 'Groceries' }]);
    assert.equal(sent.length, 4);
    return modelReply([
      { id: 0, category: 'Transport' },
      { id: 1, category: null },
      { id: 2, category: 'Travel & Social' },
      { id: 3, category: 'Work' },
    ]);
  });
  app.post([dime(1, 'Кофе'), dime(2, 'кофе')]);
  app.post([purchase(1, 'КОФЕ'), purchase(2, 'такси'), purchase(3, 'покупка'), purchase(4, 'билет'), purchase(5, 'глобус')]);
  app.classify();
  assert.deepEqual(app.rows.slice(2).map((row) => row[3]), ['Eating Out', 'Transport', '', '', '']);
  assert.equal(app.rows[4][11], 'Недостаточно данных');
  assert.equal(app.rows[5][8], 'Отменена');
  assert.equal(app.rows[6][11], 'Ожидает классификации');
  app.classify();
  assert.equal(app.rows[6][3], 'Groceries');
  app.classify();
  assert.equal(modelCalls, 2);
  app.post([purchase(2, 'такси', 2)]);
  assert.equal(app.rows[3][3], 'Transport');
  assert.equal(app.rows[3][8], 'Отменена');
});

test('model failures keep rows eligible for the next classification', () => {
  const app = setup(() => { throw new Error('offline'); });
  app.post([purchase(1, 'такси')]);
  assert.throws(app.classify, /не вернул результаты/);
  assert.equal(app.rows[0][11], 'Ожидает классификации');
});
