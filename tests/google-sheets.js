import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = ['Sheets.gs', 'Ledger.gs', 'Classify.gs']
  .map((file) => readFileSync(new URL('../apps-script/' + file, import.meta.url), 'utf8')).join('\n');

export function setup(duringModel) {
  const rows = [];
  const receipts = [];
  const writes = [];
  const dateFormats = new Map();
  const bySheet = new Map([['Операции', rows], ['Отмены Telegram', receipts]]);
  let locked = false;
  const settings = { SPREADSHEET_ID: 'test', SYNC_SECRET: 'secret', GEMINI_API_KEY: 'fake', GEMINI_MODEL: 'gemini-test' };
  const context = vm.createContext({
    LockService: { getScriptLock: () => ({
      waitLock() { assert.equal(locked, false); locked = true; },
      releaseLock() { assert.equal(locked, true); locked = false; },
    }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => settings[key] }) },
    SpreadsheetApp: {
      flush() {},
      openById: () => ({ getSheetByName: () => ({
        getMaxRows: () => 3000,
        getRange: (row, column) => ({ setNumberFormat: (format) => dateFormats.set(row + ':' + column, format) }),
      }) }),
    },
    ContentService: { MimeType: { JSON: 'JSON' }, createTextOutput: (body) => ({
      setMimeType: () => JSON.parse(body),
    }) },
    Sheets: { Spreadsheets: { Values: {
      get: (_id, range) => ({ values: bySheet.get(range.split("'")[1]).map((row) => [...row]) }),
      batchUpdate({ data, valueInputOption }) {
        assert.equal(locked, true);
        assert.equal(valueInputOption, 'RAW');
        for (const { range, values: [value] } of data) {
          const [, column, writtenRow] = /!([A-Z])(\d+)/.exec(range);
          const index = Number(writtenRow) - 2;
          const sheet = bySheet.get(range.split("'")[1]);
          const target = sheet[index] ||= [];
          const pos = column.charCodeAt(0) - 65;
          value.forEach((cell, offset) => { target[pos + offset] = cell; });
          writes.push(range);
        }
      },
    } } },
    UrlFetchApp: { fetch: (_url, options) => {
      assert.equal(locked, false);
      return duringModel(JSON.parse(options.payload));
    } },
  });
  vm.runInContext(code, context);
  const request = (payload) => context.doPost({ postData: { contents: JSON.stringify(payload) } });
  return {
    rows, receipts, writes, dateFormats, request,
    post: (entries, secret = 'secret') => request({ rows: entries, secret }),
    classify: () => context.classifyWeekly(),
  };
}
