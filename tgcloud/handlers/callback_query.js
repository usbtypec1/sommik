import { api } from 'sdk';
import { authorizedNamespace, ownsOperation } from '../lib/access.js';
import { handleDateButton } from '../lib/date-editor.js';
import { formatOperation } from '../lib/input.js';
import { submit } from '../lib/sheets.js';

export default async function (query) {
  const message = query.message;
  const namespace = await authorizedNamespace(message?.chat, query.from);
  if (namespace === null) return;
  if (query.data?.startsWith('dt:')) {
    await handleDateButton(query, namespace);
    return;
  }
  if (typeof query.data !== 'string' || !query.data.startsWith('undo:')) return;
  const target = query.data.slice('undo:'.length);
  if (!ownsOperation(target, namespace)) return;

  const result = await submit({ kind: 'undo', id: 'callback:' + namespace + query.id, target });
  let status = 'Отмена в очереди';
  if (result) status = result.operation ? 'Отменено' : 'Уже отменено';
  try {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: status });
  } catch (error) {
    if (error.code !== 400) throw error;
  }
  if (!result?.operation) return;
  // The same callback can be retried after the receipt was already edited.
  try {
    await api.editMessageText({
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: 'Отменено: ' + formatOperation(result.operation),
      reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    if (error.code !== 400) throw error;
  }
}
