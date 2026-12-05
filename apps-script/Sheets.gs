const SHEET_NAME = 'Операции';
const UNDO_SHEET = 'Отмены Telegram';
const HEADERS = [
  'Date', 'Note', 'Amount', 'Category', 'Type', 'Currency', 'Account',
  'Источник', 'Статус', 'ID', 'Версия', 'Классификация', 'Только дата',
];
const COL = { date: 0, note: 1, amount: 2, category: 3, type: 4, currency: 5, account: 6,
  source: 7, status: 8, id: 9, version: 10, classification: 11, dateOnly: 12 };
const ACTIVE = 'Активна';
const CANCELED = 'Отменена';
const WAITING = 'Ожидает классификации';
const UNKNOWN = 'Недостаточно данных';
const LABELED = 'Определена';

function setupSheet() {
  const bookId = privateProperty('SPREADSHEET_ID');
  const book = bookId ? SpreadsheetApp.openById(bookId) : SpreadsheetApp.getActiveSpreadsheet();
  if (!book) throw new Error('Укажи SPREADSHEET_ID в свойствах проекта.');
  book.setSpreadsheetTimeZone('Asia/Bishkek');
  const sheet = book.getSheetByName(SHEET_NAME) || book.insertSheet(SHEET_NAME);
  if (sheet.getLastRow()) {
    const existing = sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0];
    if (existing.some((value, index) => value !== HEADERS[index] && (index !== COL.dateOnly || value !== ''))) {
      throw new Error('Заголовки листа «Операции» должны совпадать со схемой проекта.');
    }
    sheet.getRange(1, COL.dateOnly + 1).setValue(HEADERS[COL.dateOnly]).setFontWeight('bold');
  } else {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sheet.getRange('A2:A').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  }
  sheet.setFrozenRows(1);
  sheet.getRange('C2:C').setNumberFormat('#,##0.00');
  PropertiesService.getScriptProperties().setProperty('SPREADSHEET_ID', book.getId());
}

function privateProperty(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

function readRows(bookId) {
  return Sheets.Spreadsheets.Values.get(bookId, "'" + SHEET_NAME + "'!A2:M", {
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'SERIAL_NUMBER',
  }).values || [];
}

function withSheetLock(work) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

function writeCells(bookId, data) {
  if (!data.length) return;
  const book = SpreadsheetApp.openById(bookId);
  for (const name of [SHEET_NAME, UNDO_SHEET]) {
    const ranges = data.filter(({ range }) => range.startsWith("'" + name + "'!"));
    if (!ranges.length) continue;
    const requiredRows = Math.max(...ranges.map(({ range }) => Number(/\d+$/.exec(range)[0])));
    const sheet = book.getSheetByName(name);
    const existingRows = sheet.getMaxRows();
    if (requiredRows <= existingRows) continue;
    sheet.insertRowsAfter(existingRows, requiredRows - existingRows);
    if (name === SHEET_NAME) {
      sheet.getRange(existingRows + 1, 1, requiredRows - existingRows, 1).setNumberFormat('yyyy-mm-dd hh:mm:ss');
      sheet.getRange(existingRows + 1, 3, requiredRows - existingRows, 1).setNumberFormat('#,##0.00');
    }
    SpreadsheetApp.flush();
  }

  // RAW preserves notes beginning with a formula character as ordinary text.
  Sheets.Spreadsheets.Values.batchUpdate({ valueInputOption: 'RAW', data }, bookId);
}

function validOperation(row) {
  if (!row || typeof row !== 'object') return false;
  const knownType = row.type === 'Expense' || row.type === 'Income';
  if (!knownType || !Number.isSafeInteger(row.occurred_at) || row.occurred_at < 0 ||
      row.occurred_at > 253402279199 || !Number.isSafeInteger(row.amount_minor) ||
      row.amount_minor <= 0 || row.amount_minor > 999999999999999 ||
      typeof row.note !== 'string' || row.note.length > 50000 || !row.note.trim() ||
      typeof row.id !== 'string' || row.currency !== 'KGS' || row.account !== 'Main') return false;
  if (row.source === 'Telegram') return operationKey(row.id) !== null && (row.version === 1 || row.version === 2);
  return row.source === 'Dime' && /^dime:[0-9a-f]{64}:\d+$/.test(row.id) && row.version === 1 &&
    Object.keys(CATEGORY_GUIDE[row.type]).includes(row.category);
}

function sheetDate(seconds) {
  return 25569 + (seconds + 21600) / 86400;
}

function unixDate(serial) {
  return Math.round((serial - 25569) * 86400 - 21600);
}

function valuesFor(row, existing) {
  const historic = row.source === 'Dime';
  const reused = existing || [];
  return [
    sheetDate(row.occurred_at),
    row.note,
    row.amount_minor / 100,
    historic ? row.category : reused[COL.category] || '',
    row.type, row.currency, row.account, row.source,
    row.version === 2 ? CANCELED : ACTIVE, row.id, row.version,
    historic ? 'Из Dime' : reused[COL.classification] || WAITING,
  ];
}

function indexById(rows) {
  const byId = new Map();
  rows.forEach((row, index) => {
    const id = row[COL.id];
    if (!id) return;
    if (byId.has(id)) throw new Error('Повтор ID в листе операций.');
    byId.set(id, index);
  });
  return byId;
}

function sameImportedRow(actual, expected) {
  if (!actual || !Number.isFinite(actual[COL.date]) || !Number.isFinite(actual[COL.amount]) ||
      Math.abs(actual[COL.date] - expected[COL.date]) > 0.00000001 ||
      Math.round(actual[COL.amount] * 100) !== Math.round(expected[COL.amount] * 100)) return false;
  return expected.every((value, index) => index === COL.date || index === COL.amount || actual[index] === value);
}

function syncRows(bookId, incoming) {
  return withSheetLock(() => {
    const existing = readRows(bookId);
    const indexes = indexById(existing);
    const writes = [];
    let nextIndex = existing.length;

    for (const row of incoming) {
      const index = indexes.get(row.id);
      const current = existing[index];
      if (current && current[COL.version] >= row.version) continue;
      const target = (index ?? nextIndex++) + 2;
      writes.push({ range: "'" + SHEET_NAME + "'!A" + target + ':L' + target,
        values: [valuesFor(row, current)] });
    }
    writeCells(bookId, writes);

    if (incoming.some((row) => row.source === 'Dime')) {
      const saved = readRows(bookId);
      const savedIndexes = indexById(saved);
      for (const row of incoming) {
        if (row.source === 'Dime' && !sameImportedRow(saved[savedIndexes.get(row.id)], valuesFor(row))) {
          return { ok: false, error: 'import_verification' };
        }
      }
    }
    return { ok: true, count: incoming.length };
  });
}

function doPost(event) {
  const result = (data) => ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
  try {
    const payload = JSON.parse(event.postData.contents);
    const secret = privateProperty('SYNC_SECRET');
    if (!secret || typeof payload.secret !== 'string' || !equalSecret(secret, payload.secret)) {
      return result({ ok: false, error: 'unauthorized' });
    }
    const bookId = privateProperty('SPREADSHEET_ID');
    if (!bookId) return result({ ok: false, error: 'not_configured' });
    if (payload.action === 'report') return result(reportRows(bookId, payload));
    if (payload.action === 'process') return result(processActions(bookId, payload.actions));
    if (payload.action === 'legacy_undos') return result(importUndoReceipts(bookId, payload.actions));
    const rows = payload.rows;
    if (!Array.isArray(rows) || rows.length > 100 || rows.some((row) => !validOperation(row)) ||
        new Set(rows.map((row) => row.id)).size !== rows.length) {
      return result({ ok: false, error: 'invalid_rows' });
    }
    return result(syncRows(bookId, rows));
  } catch {
    return result({ ok: false, error: 'sync_failed' });
  }
}

function equalSecret(left, right) {
  if (left.length !== right.length) return false;
  let different = 0;
  for (let index = 0; index < left.length; index++) different |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return different === 0;
}
