import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';

const headers = ['Date', 'Note', 'Amount', 'Category', 'Type', 'Currency', 'Account'];
const categories = {
  Expense: new Set([
    'Eating Out', 'Groceries', 'Housing And Utilities', 'Transport', 'Joy & Things',
    'Gifts & Charity', 'Clothes & Beauty', 'Healthcare', 'Travel & Social',
    'Subscriptions And Services', 'Other', 'Gadgets',
  ]),
  Income: new Set(['Work', 'Gifts', 'Investments']),
};

function timestamp(input) {
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(input);
  if (!parts) return NaN;
  const [, year, month, day, hour, minute, second, sign, offsetHours, offsetMinutes] = parts;
  const local = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
  if (local.toISOString().slice(0, 19) !== year + '-' + month + '-' + day + 'T' + hour + ':' + minute + ':' + second ||
      Number(offsetHours) >= 24 || Number(offsetMinutes) >= 60) return NaN;
  const offset = Number(offsetHours) * 3600 + Number(offsetMinutes) * 60;
  return local.getTime() / 1000 - (sign === '+' ? offset : -offset);
}

export async function readHistory(path) {
  const file = await readFile(path);
  const digest = createHash('sha256').update(file).digest('hex');
  let table;
  try {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(file);
    table = parse(content, { bom: true, skip_empty_lines: true });
  } catch {
    throw new Error('Не удалось разобрать UTF-8 CSV. Проверь разделитель, кавычки и число столбцов.');
  }
  const header = table.shift();
  if (!header || header.length !== headers.length || headers.some((value, index) => header[index] !== value)) {
    throw new Error('Ожидается CSV с заголовком Date,Note,Amount,Category,Type,Currency,Account.');
  }

  return table.map(([date, note, amount, category, type, currency, account], index) => {
    const occurredAt = timestamp(date);
    const minor = /^\d+\.\d{2}$/.test(amount) ? Number(amount.replace('.', '')) : NaN;
    if (!note.trim() || note.length > 50000 || !Number.isSafeInteger(occurredAt) ||
        occurredAt < 0 || occurredAt > 253402279199 || !Number.isSafeInteger(minor) || minor <= 0 ||
        minor > 999999999999999 || !Object.hasOwn(categories, type) || !categories[type].has(category) ||
        currency !== 'KGS' || account !== 'Main') {
      throw new Error('Неверные данные в CSV-записи № ' + (index + 1) + '.');
    }
    return {
      id: 'dime:' + digest + ':' + (index + 1), occurred_at: occurredAt, note, amount_minor: minor,
      category, type, currency, account, source: 'Dime', version: 1,
    };
  });
}

export function historySummary(rows) {
  const lines = ['Записей: ' + rows.length];
  for (const type of ['Expense', 'Income']) {
    const entries = rows.filter((row) => row.type === type);
    const total = entries.reduce((sum, row) => sum + BigInt(row.amount_minor), 0n);
    const amount = total / 100n + '.' + String(total % 100n).padStart(2, '0');
    lines.push(type + ': ' + entries.length + ', ' + amount + ' KGS');
  }
  return lines.join('\n');
}
