/**
 * Google Apps Script — Queen Board Live Commentary & Stockfish Logger
 *
 * Setup (takes 60 seconds, works on ANY Google account):
 *   1. Create a new Google Sheet (e.g. "Queen Chess Commentary Farm").
 *   2. Click Extensions -> Apps Script.
 *   3. Delete the placeholder code, paste this entire file, and click Save.
 *   4. Click Deploy -> New deployment -> Type: Web app.
 *      - Execute as: Me
 *      - Who has access: Anyone
 *   5. Click Deploy, authorize once, and copy the Web app URL:
 *      https://script.google.com/macros/s/.../exec
 *   6. Paste that URL into Queen Board's "Farm" tab (or pass --sheet-webhook to farm_queen.py).
 */

const SHEET_NAME = "QueenFarm";

const HEADERS = [
  "timestamp",
  "game_id",
  "white_elo",
  "black_elo",
  "elo_gap",
  "ply",
  "move_num",
  "side",
  "move_san",
  "fen",
  "eval_white",
  "classification",
  "cp_loss",
  "sf_best_san",
  "sf_line_1",
  "sf_line_2",
  "sf_line_3",
  "threat",
  "grounded_summary",
  "queen_best_san",
  "queen_agrees_sf",
  "queen_eval",
  "queen_critical_line",
  "queen_explanation",
  "queen_latency_ms",
];

function getOrCreateSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
  }
  return sheet;
}

function doGet() {
  const sheet = getOrCreateSheet();
  return ContentService.createTextOutput(
    JSON.stringify({ ok: true, sheet: SHEET_NAME, rows: Math.max(0, sheet.getLastRow() - 1) })
  ).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const payload = JSON.parse(raw);
    const items = Array.isArray(payload.rows) ? payload.rows : [payload];
    const sheet = getOrCreateSheet();

    const matrix = items.map(function (row) {
      return HEADERS.map(function (key) {
        const val = row[key];
        return val === undefined || val === null ? "" : String(val);
      });
    });

    if (matrix.length > 0) {
      sheet
        .getRange(sheet.getLastRow() + 1, 1, matrix.length, HEADERS.length)
        .setValues(matrix);
    }

    return ContentService.createTextOutput(
      JSON.stringify({ ok: true, appended: matrix.length, total_rows: sheet.getLastRow() - 1 })
    ).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: String(err) })
    ).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}
