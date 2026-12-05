import { api } from 'sdk';
import { ownsOperation } from './access.js';
import { bishkekDay, formatBishkekDate, formatOperation } from './input.js';
import { submit } from './sheets.js';

const offset = 21600;
const daySeconds = 86400;
const months = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];

function dayCode(seconds) {
  return new Date((seconds + offset) * 1000).toISOString().slice(0, 10).replaceAll('-', '');
}

function dateFromCode(code) {
  if (!/^\d{8}$/.test(code ?? '')) return null;
  const date = new Date(Date.UTC(Number(code.slice(0, 4)), Number(code.slice(4, 6)) - 1, Number(code.slice(6))));
  const seconds = date.getTime() / 1000 - offset;
  return seconds >= 0 && dayCode(seconds) === code ? date : null;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function button(id, text, action, ...args) {
  return { text, callback_data: ['dt', id, action, ...args].join(':') };
}

export function receiptMarkup(operation) {
  const { id, occurred_at, date_only } = operation;
  const day = dayCode(occurred_at);
  const rows = [[{ text: 'Отменить', callback_data: 'undo:' + id }, button(id, 'Дата и время', 'm', day)]];
  if (date_only) rows.push([button(id, 'Указать время', 'h', day)]);
  return { inline_keyboard: rows };
}

export function formatReceipt(operation) {
  const time = new Date((operation.occurred_at + offset) * 1000).toISOString().slice(11, 16);
  return formatOperation(operation) + '\n' + formatBishkekDate(operation.occurred_at) +
    (operation.date_only ? '' : ' · ' + time);
}

function quickDates(id, day, now) {
  const [today] = bishkekDay(now);
  const presets = ['Сегодня', 'Вчера', 'Позавчера'];
  return [
    presets.map((label, index) => button(id, label, 'd', dayCode(today - index * daySeconds))),
    [button(id, 'Календарь', 'c', day.slice(0, 6), day), button(id, 'Время', 'h', day)],
    [button(id, 'Закрыть', 'x', day)],
  ];
}

function calendar(id, month, selectedDay) {
  if (!/^\d{6}$/.test(month ?? '')) return null;
  const start = dateFromCode(month + '01');
  if (!start) return null;
  const year = start.getUTCFullYear();
  const index = start.getUTCMonth();
  const prev = dayCode(Date.UTC(year, index - 1, 1) / 1000 - offset).slice(0, 6);
  const next = dayCode(Date.UTC(year, index + 1, 1) / 1000 - offset).slice(0, 6);
  const count = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
  const padding = (start.getUTCDay() + 6) % 7;
  const spacer = (text = '·') => button(id, text, 'n');
  const rows = [
    [button(id, '‹', 'c', prev, selectedDay), spacer(months[index] + ' ' + year), button(id, '›', 'c', next, selectedDay)],
    ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(spacer),
  ];
  for (let week = 0; week < Math.ceil((padding + count) / 7); week++) {
    const cells = [];
    for (let column = 0; column < 7; column++) {
      const day = week * 7 + column - padding + 1;
      const code = month + pad(day);
      cells.push(day < 1 || day > count ? spacer() :
        button(id, (code === selectedDay ? '•' : '') + day, 'd', code));
    }
    rows.push(cells);
  }
  rows.push([button(id, 'Назад', 'm', selectedDay)]);
  return rows;
}

function hours(id, day) {
  const rows = [];
  for (let first = 0; first < 24; first += 6) {
    rows.push(Array.from({ length: 6 }, (_, index) => {
      const hour = pad(first + index);
      return button(id, hour + ' ч', 'p', day, hour);
    }));
  }
  rows.push([button(id, 'Ввести ЧЧ:ММ', 't', day), button(id, 'Назад', 'm', day)]);
  return rows;
}

function minutes(id, day, hour) {
  if (!/^(?:[01]\d|2[0-3])$/.test(hour ?? '')) return null;
  return [
    ['00', '15', '30', '45'].map((minute) => button(id, hour + ':' + minute, 's', day, hour + minute)),
    [button(id, 'Другие минуты', 't', day), button(id, 'Назад', 'h', day)],
  ];
}

async function telegramEdit(work) {
  try {
    await work();
  } catch (error) {
    if (error.code !== 400) throw error;
  }
}

async function saveDate({ id, target, day, time, chatId, receiptId }) {
  const date = dateFromCode(day);
  const occurredAt = date.getTime() / 1000 - offset +
    (time ? Number(time.slice(0, 2)) * 3600 + Number(time.slice(2)) * 60 : 0);
  const result = await submit({ kind: 'date', id, target, occurred_at: occurredAt, date_only: !time });
  if (!result) return 'Изменение в очереди · жду Google Таблицу.';
  if (!result.operation || result.operation.canceled) return 'Запись уже отменена или удалена.';
  const operation = result.operation;
  await telegramEdit(() => api.editMessageText({
    chat_id: chatId,
    message_id: receiptId,
    text: formatReceipt(operation),
    reply_markup: receiptMarkup(operation),
  }));
  return 'Сохранено · ' + formatBishkekDate(operation.occurred_at) +
    (operation.date_only ? '' : ' ' + new Date((operation.occurred_at + offset) * 1000).toISOString().slice(11, 16));
}

export async function handleDateButton(query, namespace) {
  const match = /^dt:(tg:(?:\d+:)?\d+):([a-z])(?::(\d+))?(?::(\d+))?$/.exec(query.data);
  const message = query.message;
  const chatId = message.chat.id;
  if (!match || !ownsOperation(match[1], namespace)) return;
  const [, target, action, first, second] = match;
  const answer = (text) => telegramEdit(() => api.answerCallbackQuery({ callback_query_id: query.id, text }));
  if (action === 'n') {
    await answer();
    return;
  }

  if (action === 'd' || action === 's') {
    if (!dateFromCode(first) || (action === 's' && !/^(?:[01]\d|2[0-3])[0-5]\d$/.test(second ?? ''))) return;
    await answer('Сохраняю…');
    const status = await saveDate({
      id: 'date:' + namespace + query.id, target, day: first, time: action === 's' ? second : null,
      chatId, receiptId: message.message_id,
    });
    if (!status.startsWith('Сохранено')) await api.sendMessage({ chat_id: chatId, text: status });
    return;
  }

  const day = action === 'c' ? second : first;
  if (!dateFromCode(day)) return;
  await answer();
  if (action === 't') {
    await api.sendMessage({
      chat_id: chatId,
      text: 'Введи время, например 19:37.\nДата: ' + day + ' · запись: ' + target + '/' + message.message_id,
      reply_markup: { force_reply: true, input_field_placeholder: 'ЧЧ:ММ' },
    });
    return;
  }

  const now = Date.now() / 1000;
  let rows;
  if (action === 'm') rows = quickDates(target, day, now);
  if (action === 'h') rows = hours(target, day);
  if (action === 'p') rows = minutes(target, day, second);
  if (action === 'c') rows = calendar(target, first, day);
  if (action === 'x') {
    rows = receiptMarkup({ id: target, occurred_at: dateFromCode(day).getTime() / 1000 - offset }).inline_keyboard;
  }
  if (rows) {
    await telegramEdit(() => api.editMessageReplyMarkup({
      chat_id: chatId, message_id: message.message_id, reply_markup: { inline_keyboard: rows },
    }));
  }
}

export async function handleDateReply(message, namespace) {
  const reply = message.reply_to_message;
  const match = /^Введи время, например 19:37\.\nДата: (\d{8}) · запись: (tg:(?:\d+:)?\d+)\/(\d+)$/.exec(reply?.text ?? '');
  const chatId = message.chat.id;
  if (!match || !ownsOperation(match[2], namespace) || !dateFromCode(match[1]) ||
      !reply.from?.is_bot || reply.from.id !== (await api.getMe()).id) return false;

  const exact = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(message.text.trim());
  const status = exact ? await saveDate({
    id: 'date-text:' + namespace + message.message_id,
    target: match[2], day: match[1], time: pad(exact[1]) + exact[2], chatId, receiptId: Number(match[3]),
  }) : 'Нужно время в формате ЧЧ:ММ, например 19:37. Ответь ещё раз на сообщение с датой.';
  await api.sendMessage({ chat_id: chatId, text: status });
  return true;
}
