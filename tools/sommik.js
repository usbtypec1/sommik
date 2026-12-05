import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { historySummary, readHistory } from './history.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const tgcloud = join(root, 'node_modules', '@tgcloud', 'cli', 'bin', 'tgcloud.js');
const help = `Сомик · управление установкой

  npm run sommik -- google-bundle             Подготовить Code.gs и манифест для Google
  npm run sommik -- secret                    Создать случайный SYNC_SECRET
  npm run sommik -- deploy                    Развернуть Telegram и подключить Google
  npm run sommik -- configure                 Обновить доступы и связь с Google
  npm run sommik -- verify                    Проверить вебхук, Google и аутбокс
  npm run sommik -- history <файл> [--publish] Проверить или загрузить экспорт Dime

Переменные берутся из .env в каталоге проекта и из среды. Подробности в docs/DEPLOYMENT.md.`;

function requireToken() {
  if (!/^app\d+:[A-Za-z0-9_-]+$/.test(process.env.TGCLOUD_TOKEN ?? '')) {
    throw new Error('Укажи отдельный токен Telegram Serverless в TGCLOUD_TOKEN.');
  }
}

function googleConfig() {
  const url = process.env.EXPENSE_SHEETS_URL?.trim();
  const secret = process.env.EXPENSE_SYNC_SECRET;
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url ?? '')) {
    throw new Error('EXPENSE_SHEETS_URL должен быть URL веб-приложения Apps Script с /exec.');
  }
  if (!secret || secret.length < 32) throw new Error('Укажи EXPENSE_SYNC_SECRET длиной от 32 символов.');
  return { url, secret };
}

function configureInput() {
  const items = process.env.SOMMIK_CHAT_IDS?.split(',').map((item) => item.trim()) ?? [];
  const chatIds = items.map(Number);
  if (!items.length || items.some((item) => !/^[1-9]\d*$/.test(item)) ||
      chatIds.some((id) => !Number.isSafeInteger(id)) || new Set(chatIds).size !== chatIds.length) {
    throw new Error('В SOMMIK_CHAT_IDS укажи уникальные положительные ID личных чатов через запятую.');
  }
  return { action: 'configure', ...googleConfig(), chatIds };
}

function telegram(args, { cwd = root, quiet = false } = {}) {
  const env = { ...process.env };
  delete env.EXPENSE_SYNC_SECRET;
  delete env.EXPENSE_SHEETS_URL;
  delete env.SOMMIK_CHAT_IDS;
  const result = spawnSync(process.execPath, [tgcloud, ...args], {
    cwd, env, stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8', timeout: 120000, windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error('Telegram Serverless не подтвердил команду ' + args[0] + '. Проверь доступ, сеть и настройки.');
  }
  return result.stdout;
}

async function admin(input) {
  // Keep settings out of argv and isolate the temporary endpoint from deployments.
  const stage = await mkdtemp(join(tmpdir(), 'sommik-'));
  try {
    const cloud = join(stage, 'tgcloud');
    await mkdir(join(cloud, 'endpoints'), { recursive: true });
    await copyFile(join(root, 'tgcloud.jsonc'), join(stage, 'tgcloud.jsonc'));
    const source = await readFile(join(root, 'tools', 'admin.js'), 'utf8');
    await writeFile(join(cloud, 'endpoints', 'bootstrap.js'),
      'const input = ' + JSON.stringify(input) + ';\n' + source, { mode: 0o600 });
    return telegram(['run', 'endpoints/bootstrap'], { cwd: stage, quiet: true });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function configure(input) {
  const output = await admin(input);
  if (output.includes('sommik:primary-chat-conflict')) {
    throw new Error('Первый чат отличается от настроенного. Сохрани прежний первый ID, чтобы он мог отменять старые записи.');
  }
  if (!output.includes('sommik:configured')) throw new Error('Проверь доступность Apps Script, setupSheet и SYNC_SECRET.');
  console.log('Telegram проверил подключение к Google и сохранил список чатов.');
}

async function verify() {
  const webhook = telegram(['webhook'], { quiet: true });
  console.log(webhook.trim());
  const updates = /allowed updates:\s*([^\r\n]+)/.exec(webhook)?.[1]?.split(',').map((name) => name.trim()) ?? [];
  if (!webhook.includes('in sync with your deployed handlers') || !updates.includes('message') ||
      !updates.includes('callback_query')) throw new Error('Telegram webhook не подключён к обоим обработчикам.');
  const output = await admin({ action: 'verify' });
  const status = /sommik:verify:(\d+):(\d+)/.exec(output);
  if (!status) throw new Error('Проверка Google, настроек доступа или аутбокса не прошла.');
  console.log('Google отвечает. Разрешённых чатов: ' + status[1] + '. В аутбоксе: ' + status[2] + '.');
}

async function googleBundle() {
  const destination = join(root, 'build', 'apps-script');
  await mkdir(destination, { recursive: true });
  const sources = await Promise.all(['Sheets.gs', 'Ledger.gs', 'Classify.gs']
    .map((file) => readFile(join(root, 'apps-script', file), 'utf8')));
  await writeFile(join(destination, 'Code.gs'), sources.join('\n'));
  await copyFile(join(root, 'apps-script', 'appsscript.json'), join(destination, 'appsscript.json'));
  console.log('Готово: build/apps-script/Code.gs и appsscript.json.');
}

async function publishHistory(rows) {
  const { url, secret } = googleConfig();
  for (let offset = 0; offset < rows.length; offset += 50) {
    const batch = rows.slice(offset, offset + 50);
    let result;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret, rows: batch }),
        signal: AbortSignal.timeout(45000),
      });
      if (response.ok) result = await response.json();
    } catch {
      // Keep provider errors from printing user notes, request headers or the secret.
    }
    if (result?.ok !== true || result.count !== batch.length) {
      throw new Error('Google не подтвердил записи ' + (offset + 1) + '–' +
        (offset + batch.length) + '. Повтор импорта того же файла безопасен.');
    }
    console.log('Подтверждено: ' + (offset + batch.length) + ' из ' + rows.length + '.');
  }
  console.log('Google подтвердил импорт ' + rows.length + ' записей.');
}

async function main([command, ...args]) {
  if (!command || command === '--help' || command === 'help') return console.log(help);
  if (command === 'history') {
    if (!args[0] || args[0].startsWith('--') || args.length > 2 || (args[1] && args[1] !== '--publish')) {
      throw new Error('Используй history <файл> [--publish].');
    }
    const rows = await readHistory(resolve(args[0]));
    console.log(historySummary(rows));
    if (args[1] === '--publish') await publishHistory(rows);
    return;
  }
  if (args.length) throw new Error('Неожиданный аргумент. См. --help.');
  if (command === 'secret') return console.log(randomBytes(32).toString('hex'));
  if (command === 'google-bundle') return googleBundle();
  if (!['deploy', 'configure', 'verify'].includes(command)) throw new Error('Неизвестная команда. См. --help.');
  requireToken();
  if (command === 'verify') return verify();
  const input = configureInput();
  if (command === 'configure') return configure(input);

  telegram(['fetch']);
  telegram(['push', 'tgcloud/schema.js']);
  telegram(['migrate', '--safe']);
  await configure(input);
  telegram(['push', 'tgcloud/lib/', 'tgcloud/handlers/']);
  telegram(['webhook', 'sync']);
  await verify();
}

try {
  try {
    loadEnvFile(join(root, '.env'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Не удалось прочитать .env.');
  }
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.code ? 'Ошибка чтения файла или запуска программы. Проверь путь и права доступа.' : error.message);
  process.exitCode = 1;
}
