export const harness = {};

export function sql(strings, ...values) {
  const args = [];
  let text = strings[0];
  for (const [index, value] of values.entries()) {
    if (value?.text) {
      text += value.text;
      args.push(...value.args);
    } else {
      text += '?';
      args.push(value);
    }
    text += strings[index + 1];
  }
  return { text, args };
}

export const db = Object.fromEntries(['run', 'get', 'all'].map((method) => [
  method, (query) => typeof query === 'string' ? harness.database.prepare(query)[method]() :
    harness.database.prepare(query.text)[method](...query.args),
]));

export const api = Object.fromEntries([
  'sendMessage', 'answerCallbackQuery', 'editMessageText', 'editMessageReplyMarkup', 'setMyCommands',
].map((method) => [
  method, (message) => harness.messages.push({ method, ...message }),
]));
api.getMe = async () => ({ id: 9999000 });

export function fetch(_, options) {
  const payload = JSON.parse(options.body);
  harness.requests.push(payload);
  return harness.respond(payload);
}
