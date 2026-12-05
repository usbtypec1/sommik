function rowRange(sheet, fromColumn, toColumn, number) {
  return "'" + sheet + "'!" + fromColumn + number + ':' + toColumn + number;
}

function operationResult(row) {
  return {
    id: row[COL.id],
    type: row[COL.type],
    note: row[COL.note],
    amount_minor: Math.round(row[COL.amount] * 100),
    canceled: row[COL.status] === CANCELED,
    occurred_at: unixDate(row[COL.date]),
    date_only: row[COL.dateOnly] === true,
  };
}

function reportRows(bookId, request) {
  const { from, until, recentLimit } = request;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || until <= from ||
      ![0, 6].includes(recentLimit)) return { ok: false, error: 'invalid_report' };

  const totals = { Expense: { amount: 0, count: 0 }, Income: { amount: 0, count: 0 } };
  const recent = [];
  for (const row of readRows(bookId)) {
    const timestamp = unixDate(row[COL.date]);
    const type = row[COL.type];
    if (row[COL.status] !== ACTIVE || !Object.keys(totals).includes(type) ||
        !Number.isFinite(timestamp) || timestamp < from || timestamp >= until) continue;
    totals[type].amount += Math.round(row[COL.amount] * 100);
    totals[type].count++;
    if (recentLimit) recent.push({ ...operationResult(row), timestamp });
  }
  recent.sort((left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id));
  return { ok: true, totals, recent: recent.slice(0, recentLimit) };
}

function readUndoReceipts(bookId) {
  const book = SpreadsheetApp.openById(bookId);
  if (!book.getSheetByName(UNDO_SHEET)) {
    const sheet = book.insertSheet(UNDO_SHEET);
    sheet.getRange(1, 1, 1, 2).setValues([['ID действия', 'ID записи']]);
    sheet.hideSheet();
    SpreadsheetApp.flush();
  }
  return Sheets.Spreadsheets.Values.get(bookId, "'" + UNDO_SHEET + "'!A2:B", {
    valueRenderOption: 'UNFORMATTED_VALUE',
  }).values || [];
}

function operationKey(id) {
  return /^tg:(?:(\d+):)?(\d+)$/.exec(id);
}

function actionKey(id) {
  const key = typeof id === 'string' && /^(message|callback|date|date-text):(?:(\d+):)?([A-Za-z0-9_-]{1,80})$/.exec(id);
  if (!key || (['message', 'date-text'].includes(key[1]) && !/^\d+$/.test(key[3]))) return null;
  return key;
}

function validAction(action) {
  if (!action || typeof action !== 'object') return false;
  if (action.kind === 'record') {
    return validOperation(action.row) && action.row.source === 'Telegram' &&
      action.row.version === 1 && action.row.note.length <= 500 && action.id === action.row.id;
  }
  const key = actionKey(action.id);
  if (!key) return false;
  const target = typeof action.target === 'string' && operationKey(action.target);
  if (action.kind === 'date') {
    const time = action.occurred_at;
    return Boolean(['date', 'date-text'].includes(key[1]) && target && target[1] === key[2] &&
      Number.isSafeInteger(time) && time >= 0 && time <= 253402279199 && typeof action.date_only === 'boolean' &&
      (!action.date_only || (time + 21600) % 86400 === 0));
  }
  if (action.kind !== 'undo') return false;
  if (key[1] === 'message') return action.target === null;
  return Boolean(key[1] === 'callback' && target && target[1] === key[2]);
}

function lastActiveTelegram(rows, namespace, before) {
  let index;
  let newest = 0;
  rows.forEach((row, candidate) => {
    if (row[COL.source] !== 'Telegram' || row[COL.status] !== ACTIVE) return;
    const key = operationKey(row[COL.id]);
    if (!key || key[1] !== namespace) return;
    const id = Number(key[2]);
    if (id < before && id > newest) {
      index = candidate;
      newest = id;
    }
  });
  return index;
}

function processActions(bookId, actions) {
  if (!Array.isArray(actions) || !actions.length || actions.length > 25 ||
      actions.some((action) => !validAction(action)) ||
      new Set(actions.map((action) => action.id)).size !== actions.length) {
    return { ok: false, error: 'invalid_actions' };
  }

  return withSheetLock(() => {
    const rows = readRows(bookId);
    const indexes = indexById(rows);
    const needsReceipts = actions.some((action) => action.kind !== 'record');
    const receipts = needsReceipts ? readUndoReceipts(bookId) : [];
    const targets = new Map(receipts);
    const changed = new Set();
    const editedDates = new Set();
    const writes = [];
    const results = [];

    for (const action of actions) {
      if (action.kind === 'record') {
        if (!indexes.has(action.id)) {
          indexes.set(action.id, rows.length);
          changed.add(rows.length);
          rows.push(valuesFor(action.row));
        }
        results.push({ id: action.id, operation: operationResult(rows[indexes.get(action.id)]) });
        continue;
      }

      if (!targets.has(action.id)) {
        const [, , namespace, key] = actionKey(action.id);
        const index = action.target === null
          ? lastActiveTelegram(rows, namespace, Number(key))
          : indexes.get(action.target);
        const row = rows[index];
        const target = row?.[COL.source] === 'Telegram' && row[COL.status] === ACTIVE ? row[COL.id] : '';
        if (target) {
          row[COL.version]++;
          if (action.kind === 'date') {
            row[COL.date] = sheetDate(action.occurred_at);
            row[COL.dateOnly] = action.date_only;
          } else {
            row[COL.status] = CANCELED;
          }
          changed.add(index);
        }
        targets.set(action.id, target);
        writes.push({ range: rowRange(UNDO_SHEET, 'A', 'B', receipts.length + writes.length + 2),
          values: [[action.id, target]] });
      }

      const index = indexes.get(targets.get(action.id));
      const operation = rows[index];
      if (operation && action.kind === 'date') editedDates.add(index);
      results.push({ id: action.id, operation: operation ? operationResult(operation) : null });
    }

    for (const index of changed) {
      const lastColumn = rows[index].length > COL.dateOnly ? 'M' : 'L';
      writes.push({ range: rowRange(SHEET_NAME, 'A', lastColumn, index + 2), values: [rows[index]] });
    }
    // Keep the cancellation and its de-duplication receipt in a single atomic Sheets request.
    writeCells(bookId, writes);
    if (editedDates.size) {
      const sheet = SpreadsheetApp.openById(bookId).getSheetByName(SHEET_NAME);
      for (const index of editedDates) {
        sheet.getRange(index + 2, COL.date + 1).setNumberFormat(rows[index][COL.dateOnly]
          ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm:ss');
      }
      SpreadsheetApp.flush();
    }
    return { ok: true, results };
  });
}

function importUndoReceipts(bookId, actions) {
  if (!Array.isArray(actions) || actions.length > 100 || actions.some((action) =>
    !action || !actionKey(action.id) ||
    (action.target !== null && (typeof action.target !== 'string' || !operationKey(action.target))))) {
    return { ok: false, error: 'invalid_actions' };
  }
  return withSheetLock(() => {
    const receipts = readUndoReceipts(bookId);
    const targets = new Map(receipts);
    const operations = new Map(readRows(bookId).filter((row) => row[COL.source] === 'Telegram')
      .map((row) => [row[COL.id], row]));
    const writes = [];
    for (const { id, target } of actions) {
      if (target && operations.get(target)?.[COL.status] !== CANCELED) return { ok: false, error: 'unconfirmed_undo' };
      if (targets.has(id)) {
        if ((targets.get(id) || '') !== (target || '')) return { ok: false, error: 'undo_conflict' };
        continue;
      }
      targets.set(id, target);
      writes.push({ range: rowRange(UNDO_SHEET, 'A', 'B', receipts.length + writes.length + 2),
        values: [[id, target || '']] });
    }
    writeCells(bookId, writes);
    return { ok: true, count: actions.length };
  });
}
