import { api } from 'sdk';
import { authorizedNamespace } from '../lib/access.js';
import { botCommands } from '../lib/commands.js';
import { formatReceipt, handleDateReply, receiptMarkup } from '../lib/date-editor.js';
import {
  account, bishkekPeriod, currency, formatBishkekDate, formatMoney, formatOperation, parseOperation,
} from '../lib/input.js';
import { flush, report, submit } from '../lib/sheets.js';
import { pendingCount } from '../lib/store.js';

const reportTitles = { '/week': 'Неделя', '/month': 'Месяц' };

export default async function (message) {
  if (typeof message.text !== 'string') return;
  const namespace = await authorizedNamespace(message.chat, message.from);
  if (namespace === null) return;

  const chatId = message.chat.id;
  const send = (text, extra) => api.sendMessage({ chat_id: chatId, text, ...extra });
  const text = message.text.trim();
  if (await handleDateReply(message, namespace)) return;
  if (text === '/start') {
    await api.setMyCommands({ scope: { type: 'chat', chat_id: chatId }, commands: botCommands });
    const menu = botCommands.map(({ command, description }) => '/' + command + ' — ' + description.toLowerCase());
    await send(['Расход: 180 кофе', 'Доход: +35000 зарплата', '', ...menu].join('\n'));
    await flush();
    return;
  }

  if (text === '/undo') {
    const result = await submit({ kind: 'undo', id: 'message:' + namespace + message.message_id, target: null });
    if (!result) {
      await send('Отмена в очереди · жду подтверждения от таблицы.');
    } else {
      await send(result.operation ? 'Отменено: ' + formatOperation(result.operation) : 'Нечего отменять.');
    }
    return;
  }

  if (text === '/today' || Object.hasOwn(reportTitles, text)) {
    const isToday = text === '/today';
    const [from, until] = bishkekPeriod(text, Date.now() / 1000);
    await flush();
    const data = await report(from, until, isToday ? 6 : 0);
    const waiting = await pendingCount();
    if (!data) {
      const suffix = waiting ? '\nОжидают выгрузки: ' + waiting : '';
      await send('Не удалось получить отчёт из Google Таблицы. Попробуй позже.' + suffix);
      return;
    }

    const { totals, recent } = data;
    const expense = totals.Expense.amount;
    const income = totals.Income.amount;
    const count = totals.Expense.count + totals.Income.count;
    const lines = ['Расходы: ' + formatMoney(expense), 'Доходы: ' + formatMoney(income)];
    if (isToday) {
      for (const operation of recent) lines.push(formatOperation(operation));
      if (count > recent.length) lines.push('Ещё операций: ' + (count - recent.length));
    } else {
      lines.unshift(reportTitles[text] + ' · ' + formatBishkekDate(from) + ' — ' + formatBishkekDate(until - 1));
      const balance = income - expense;
      const sign = balance < 0 ? '−' : balance > 0 ? '+' : '';
      lines.push('Разница: ' + sign + formatMoney(balance), 'Операций: ' + count);
    }
    if (waiting) lines.push('Ожидают выгрузки: ' + waiting);
    await send(lines.join('\n'));
    return;
  }

  const parsed = parseOperation(text);
  if (parsed.error || text.startsWith('/')) {
    await send(parsed.error ?? 'Список команд — /start.');
    await flush();
    return;
  }

  const id = 'tg:' + namespace + message.message_id;
  const row = { ...parsed, id, occurred_at: message.date, account, currency, source: 'Telegram', version: 1 };
  const result = await submit({ kind: 'record', id, row });
  if (result?.operation?.canceled) {
    await send('Уже отменено: ' + formatOperation(result.operation));
    return;
  }
  const status = result ? '' : '\nВ очереди · жду подтверждения от таблицы.';
  const operation = result?.operation ?? row;
  await send(formatReceipt(operation) + status, {
    reply_markup: receiptMarkup(operation),
  });
}
