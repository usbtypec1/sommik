import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readHistory } from '../tools/history.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const csvHeader = 'Date,Note,Amount,Category,Type,Currency,Account\r\n';

test('CLI reads UTF-8 CSV with Windows line endings, retains duplicates and handles paths with spaces', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sommik history '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entry = '2026-12-03 12:13:14 +0600,"кофе, ""с собой""",120.30,Eating Out,Expense,KGS,Main\r\n';
  const csv = join(directory, 'Dime export.csv');
  await writeFile(csv, '\uFEFF' + csvHeader + entry + entry);
  const [first, second] = await readHistory(csv);
  assert.notEqual(first.id, second.id);
  assert.equal(first.note, 'кофе, "с собой"');
  assert.equal(first.occurred_at, Date.parse('2026-12-03T06:13:14Z') / 1000);
  const result = spawnSync(process.execPath, [join(root, 'tools', 'sommik.js'), 'history', csv], {
    cwd: directory, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Expense: 2, 240\.60 KGS/);
  assert.doesNotMatch(result.stdout, /кофе/);
});

test('deployment configures access before enabling handlers and cleans its temporary endpoint', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sommik deploy '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(join(root, 'tools'), join(directory, 'tools'), { recursive: true });
  await cp(join(root, 'node_modules', 'csv-parse'), join(directory, 'node_modules', 'csv-parse'), { recursive: true });
  await writeFile(join(directory, 'package.json'), '{"type":"module"}');
  await writeFile(join(directory, 'tgcloud.jsonc'), '{}');
  const fake = join(directory, 'node_modules', '@tgcloud', 'cli', 'bin');
  await mkdir(fake, { recursive: true });
  await writeFile(join(fake, 'tgcloud.js'), `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_TRACE, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (!process.env.TGCLOUD_TOKEN || process.env.EXPENSE_SYNC_SECRET) process.exit(3);
if (args[0] === 'run') {
  const staged = fs.readFileSync(path.join('tgcloud', 'endpoints', 'bootstrap.js'), 'utf8');
  if (staged.includes('"action":"configure"') && staged.includes('"chatIds":[100001,100002]')) {
    console.log('sommik:configured');
  } else if (staged.includes('"action":"verify"')) console.log('sommik:verify:2:0');
} else if (args[0] === 'webhook') {
  console.log('allowed updates: message, callback_query\\nin sync with your deployed handlers');
}
`);
  const trace = join(directory, 'trace.jsonl');
  const env = {
    ...process.env, TEST_TRACE: trace, TGCLOUD_TOKEN: 'app123:fixture',
    EXPENSE_SHEETS_URL: 'https://script.google.com/macros/s/test/exec',
    EXPENSE_SYNC_SECRET: 'x'.repeat(32), SOMMIK_CHAT_IDS: '100001,100002',
  };
  const result = spawnSync(process.execPath, [join(directory, 'tools', 'sommik.js'), 'deploy'], {
    env, cwd: directory, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Разрешённых чатов: 2/);
  assert.doesNotMatch(result.stdout, /app123:fixture|xxxxxxxx/);
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(({ args }) => args.join(' ')), [
    'fetch', 'push tgcloud/schema.js', 'migrate --safe', 'run endpoints/bootstrap',
    'push tgcloud/lib/ tgcloud/handlers/', 'webhook sync', 'webhook', 'run endpoints/bootstrap',
  ]);
  for (const { args, cwd } of calls) {
    if (args[0] === 'run') await assert.rejects(readFile(join(cwd, 'tgcloud/endpoints/bootstrap.js')), { code: 'ENOENT' });
  }
});
