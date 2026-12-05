export const account = 'Main';
export const currency = 'KGS';

const amountPattern = /^[+]?\d+(?:[,.]\d{1,2})?$/u;
const amountLike = /^[+-]?\d+(?:[,.]\d*)?$/u;
const example = 'Напиши сумму и заметку. Например: 180 кофе или +35000 зарплата.';

export function parseOperation(text) {
  const input = text.trim();
  const parts = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(input);
  const last = /^(.*?)\s+(\S+)$/su.exec(input);
  if (!parts || (amountLike.test(parts[1]) && last && amountLike.test(last[2]))) {
    return { error: example };
  }

  const firstIsAmount = amountLike.test(parts[1]);
  const amount = firstIsAmount ? parts[1] : last?.[2];
  const note = (firstIsAmount ? parts[2] : last?.[1])?.trim();
  if (!amountPattern.test(amount ?? '') || !note || !/[\p{L}\p{S}]/u.test(note)) {
    return { error: example };
  }

  const [whole, fractional = ''] = amount.split(/[,.]/u);
  const minor = Number(whole) * 100 + Number(fractional.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor > 999999999999999) {
    return { error: 'Укажи положительную сумму с точностью до двух знаков после запятой.' };
  }
  if (note.length > 500) return { error: 'Сократи заметку до 500 символов.' };
  return { amount_minor: minor, note, type: amount.startsWith('+') ? 'Income' : 'Expense' };
}

const bishkekOffset = 6 * 3600;
const daySeconds = 86400;

export function bishkekDay(nowSeconds) {
  const start = Math.floor((nowSeconds + bishkekOffset) / daySeconds) * daySeconds - bishkekOffset;
  return [start, start + daySeconds];
}

export function bishkekPeriod(command, nowSeconds) {
  const [dayStart, dayEnd] = bishkekDay(nowSeconds);
  const date = new Date((dayStart + bishkekOffset) * 1000);
  if (command === '/week') {
    const daysSinceMonday = (date.getUTCDay() + 6) % 7;
    const monday = dayStart - daysSinceMonday * daySeconds;
    return [monday, monday + 7 * daySeconds];
  }
  if (command === '/month') {
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    return [month, month + 1].map((index) => Date.UTC(year, index, 1) / 1000 - bishkekOffset);
  }
  return [dayStart, dayEnd];
}

export function formatBishkekDate(seconds) {
  const [year, month, day] = new Date((seconds + bishkekOffset) * 1000).toISOString().slice(0, 10).split('-');
  return [day, month, year].join('.');
}

export function formatMoney(minor) {
  const absolute = Math.abs(minor);
  const whole = String(Math.trunc(absolute / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  const fraction = absolute % 100;
  return whole + (fraction ? ',' + String(fraction).padStart(2, '0') : '') + ' сом';
}

export function formatOperation(operation) {
  const sign = operation.type === 'Income' ? '+' : '−';
  return sign + formatMoney(operation.amount_minor) + ' · ' + operation.note;
}
