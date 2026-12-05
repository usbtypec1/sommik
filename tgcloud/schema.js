import { integer, table, text } from 'sdk/db';

export const settings = table('settings', {
  key: text().primaryKey(),
  value: text().notNull(),
});

export const outbox = table('outbox', {
  sequence: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique(),
  payload: text().notNull(),
});
