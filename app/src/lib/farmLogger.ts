import { Chess, type Square } from "chess.js";
import type { PvLine } from "./types";
import { formatEvalWhite } from "./chessCoach";

export interface FarmRow {
  timestamp: string;
  game_id: string;
  white_elo: number;
  black_elo: number;
  elo_gap: number;
  ply: number;
  move_num: number;
  side: "White" | "Black";
  move_san: string;
  fen: string;
  eval_white: string;
  classification: string;
  cp_loss: number;
  sf_best_san: string;
  sf_line_1: string;
  sf_line_2: string;
  sf_line_3: string;
  threat: string;
  grounded_summary: string;
  queen_best_san: string;
  queen_agrees_sf: string;
  queen_eval: string;
  queen_critical_line: string;
  queen_explanation: string;
  queen_latency_ms: number | "";
}

export interface FarmedGame {
  gameId: string;
  whiteElo: number;
  blackElo: number;
  ucis: string[];
  result: string;
  rows: FarmRow[];
}

export function parseFarmedJsonlToGames(jsonlText: string): FarmedGame[] {
  const byId = new Map<string, FarmRow[]>();
  for (const line of jsonlText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as FarmRow;
      if (!row.game_id || !row.move_san) continue;
      const list = byId.get(row.game_id) ?? [];
      list.push(row);
      byId.set(row.game_id, list);
    } catch {
      // skip malformed line
    }
  }

  const games: FarmedGame[] = [];
  for (const [gameId, rows] of byId.entries()) {
    rows.sort((a, b) => a.ply - b.ply);
    const g = new Chess();
    const ucis: string[] = [];
    for (const r of rows) {
      try {
        const mv = g.move(r.move_san);
        if (!mv) break;
        ucis.push(`${mv.from}${mv.to}${mv.promotion ?? ""}`);
      } catch {
        break;
      }
    }
    if (ucis.length > 0) {
      games.push({
        gameId,
        whiteElo: rows[0].white_elo,
        blackElo: rows[0].black_elo,
        ucis,
        result: g.isCheckmate() ? (g.turn() === "w" ? "0-1" : "1-0") : g.isDraw() ? "1/2-1/2" : "*",
        rows,
      });
    }
  }
  return games;
}

export const FARM_CSV_HEADERS: Array<keyof FarmRow> = [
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

export function pickAsymmetricElos(
  minElo: number,
  maxElo: number,
  minGap: number
): [number, number] {
  const lo = Math.min(minElo, maxElo);
  const hi = Math.max(minElo, maxElo);
  const steps = Math.max(1, Math.floor((hi - lo) / 50));
  const targetGap = Math.min(minGap, Math.max(0, hi - lo));

  for (let i = 0; i < 40; i++) {
    const w = lo + Math.floor(Math.random() * (steps + 1)) * 50;
    const b = lo + Math.floor(Math.random() * (steps + 1)) * 50;
    if (Math.abs(w - b) >= targetGap) return [w, b];
  }
  return [lo, hi];
}

export function formatPvAsSanLine(fen: string, pv: PvLine | undefined): string {
  if (!pv || !pv.pv || pv.pv.length === 0) return "";
  const g = new Chess(fen);
  const turn = g.turn();
  const sans: string[] = [];
  for (const u of pv.pv.slice(0, 6)) {
    try {
      const m = g.move({
        from: u.slice(0, 2) as Square,
        to: u.slice(2, 4) as Square,
        promotion: u.length > 4 ? u[4] : "q",
      });
      if (!m) break;
      sans.push(m.san);
    } catch {
      break;
    }
  }
  const cpW = turn === "w" ? pv.cp : -pv.cp;
  const mateW = pv.mate === null ? null : turn === "w" ? pv.mate : -pv.mate;
  return `(${formatEvalWhite(cpW, mateW)}) ${sans.join(" ")}`;
}

function escapeCsvCell(val: unknown): string {
  const s = val === undefined || val === null ? "" : String(val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function farmRowsToCsv(rows: FarmRow[]): string {
  const lines = [FARM_CSV_HEADERS.join(",")];
  for (const row of rows) {
    lines.push(FARM_CSV_HEADERS.map((k) => escapeCsvCell(row[k])).join(","));
  }
  return lines.join("\n");
}

export function downloadFarmCsv(rows: FarmRow[]): void {
  const csv = farmRowsToCsv(rows);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `queen-farm-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export async function sendRowToGoogleSheet(
  webhookUrl: string,
  row: FarmRow
): Promise<{ ok: boolean; error?: string }> {
  const clean = webhookUrl.trim();
  if (!clean) return { ok: false, error: "No webhook URL" };
  try {
    // Use text/plain to avoid CORS preflight failures against Google Apps Script Web Apps
    await fetch(clean, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(row),
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const APPS_SCRIPT_SNIPPET = `const SHEET_NAME = "QueenFarm";
const HEADERS = ${JSON.stringify(FARM_CSV_HEADERS)};

function getOrCreateSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let s = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (s.getLastRow() === 0) {
    s.appendRow(HEADERS);
    s.setFrozenRows(1);
    s.getRange(1, 1, 1, HEADERS.length).setFontWeight("bold");
  }
  return s;
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const data = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    const items = Array.isArray(data.rows) ? data.rows : [data];
    const s = getOrCreateSheet();
    const matrix = items.map(r => HEADERS.map(k => (r[k] == null ? "" : String(r[k]))));
    if (matrix.length) s.getRange(s.getLastRow() + 1, 1, matrix.length, HEADERS.length).setValues(matrix);
    return ContentService.createTextOutput(JSON.stringify({ ok: true, appended: matrix.length }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}`;
