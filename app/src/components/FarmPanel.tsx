import { useRef, useState } from "react";
import {
  APPS_SCRIPT_SNIPPET,
  downloadFarmCsv,
  parseFarmedJsonlToGames,
  type FarmedGame,
  type FarmRow,
} from "../lib/farmLogger";

export interface FarmConfig {
  minElo: number;
  maxElo: number;
  minGap: number;
  onlyInteresting: boolean;
  skipOpeningPlies: number;
  sheetWebhook: string;
}

export function FarmPanel({
  running,
  statusText,
  currentMatch,
  gamesCompleted,
  farmedGames,
  rows,
  syncedCount,
  queenOnline,
  config,
  onConfigChange,
  onStart,
  onStop,
  onClearRows,
  onWatchGame,
  onImportGames,
}: {
  running: boolean;
  statusText: string;
  currentMatch: { gameId: string; whiteElo: number; blackElo: number; ply: number } | null;
  gamesCompleted: number;
  farmedGames: FarmedGame[];
  rows: FarmRow[];
  syncedCount: number;
  queenOnline: boolean;
  config: FarmConfig;
  onConfigChange: (next: FarmConfig) => void;
  onStart: () => void;
  onStop: () => void;
  onClearRows: () => void;
  onWatchGame: (game: FarmedGame, startAtPly?: number) => void;
  onImportGames: (games: FarmedGame[]) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const queenRows = rows.filter((r) => Boolean(r.queen_best_san));
  const agreeCount = queenRows.filter(
    (r) => String(r.queen_agrees_sf).toLowerCase() === "true"
  ).length;
  const agreePct = queenRows.length > 0 ? Math.round((agreeCount / queenRows.length) * 100) : null;

  const copyScript = async () => {
    try {
      await navigator.clipboard.writeText(APPS_SCRIPT_SNIPPET);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleFileUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseFarmedJsonlToGames(text);
      if (parsed.length === 0) {
        setImportMsg("No valid farmed games found in that JSONL file.");
      } else {
        onImportGames(parsed);
        setImportMsg(`Imported ${parsed.length} farmed game${parsed.length > 1 ? "s" : ""}.`);
      }
    } catch {
      setImportMsg("Could not read JSONL file.");
    }
  };

  return (
    <section className="panel" aria-label="Queen Commentary Farmer">
      <div className="panel-header">
        <h2 className="panel-title">Bot-vs-Bot Queen Farm</h2>
        <span className={`engine-badge ${running ? "thinking" : queenOnline ? "ready" : ""}`}>
          {running ? "Farming…" : queenOnline ? "Queen live" : "Queen offline"}
        </span>
      </div>

      <p className="field-hint" style={{ marginBottom: 10 }}>
        Plays asymmetric Stockfish bots (random 1000–2500 Elo) live on the board while farming
        Queen 4B commentary alongside Stockfish Top-3 lines. Click any farmed game below to replay
        it in first-person with Queen&apos;s exact comments.
      </p>

      {/* Start / Stop & Export buttons */}
      <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
        {!running ? (
          <button
            id="start-farm-btn"
            type="button"
            className="btn btn-primary"
            style={{ flex: 1 }}
            onClick={onStart}
          >
            ▶ Start Continuous Farm
          </button>
        ) : (
          <button
            id="stop-farm-btn"
            type="button"
            className="btn"
            style={{ flex: 1, borderColor: "var(--semantic-red)", color: "var(--semantic-red)" }}
            onClick={onStop}
          >
            ■ Stop Farming
          </button>
        )}
        <button
          id="export-farm-csv-btn"
          type="button"
          className="btn btn-sm"
          disabled={rows.length === 0}
          onClick={() => downloadFarmCsv(rows)}
          title="Download CSV ready to import into Google Sheets"
        >
          CSV ({rows.length})
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => fileInputRef.current?.click()}
          title="Import farmed_queen.jsonl from headless farm_queen.py"
        >
          Import JSONL
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".jsonl,.txt"
          style={{ display: "none" }}
          onChange={(e) => handleFileUpload(e.target.files?.[0])}
        />
      </div>

      {importMsg && (
        <p className="field-hint" style={{ color: "var(--semantic-emerald)", marginBottom: 8 }}>
          {importMsg}
        </p>
      )}

      {/* Live status & metrics */}
      <div className="eval-card" style={{ marginBottom: 10, padding: "8px 12px" }}>
        <div style={{ fontSize: "0.76rem" }}>
          <div style={{ fontWeight: 600, color: "var(--text-primary)" }}>
            {currentMatch
              ? `White ${currentMatch.whiteElo} vs Black ${currentMatch.blackElo} · ply ${currentMatch.ply}`
              : statusText || "Idle — ready to farm"}
          </div>
          <div style={{ fontSize: "0.71rem", color: "var(--text-muted)", marginTop: 2 }}>
            {statusText}
          </div>
        </div>
        <div className="eval-meta">
          <div>
            {Math.max(gamesCompleted, farmedGames.length)} games · {rows.length} rows
          </div>
          <div>
            {agreePct !== null ? `Queen=SF ${agreePct}%` : ""}
            {syncedCount > 0 ? ` · Sheets ${syncedCount}` : ""}
          </div>
        </div>
      </div>

      {/* FARMED GAMES — FIRST-PERSON REPLAY */}
      {farmedGames.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <div className="panel-header" style={{ marginBottom: 6 }}>
            <span className="field-label">Farmed Games · Watch in First-Person</span>
            <button type="button" className="btn btn-xs" onClick={onClearRows} disabled={running}>
              Clear
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220, overflowY: "auto" }}>
            {[...farmedGames].reverse().map((fg) => {
              const qCount = fg.rows.filter((r) => Boolean(r.queen_best_san)).length;
              const firstQueenPly = fg.rows.find((r) => Boolean(r.queen_best_san))?.ply ?? fg.ucis.length;
              return (
                <div key={fg.gameId} className="game-item">
                  <div className="game-meta">
                    <div className="game-title">
                      White {fg.whiteElo} vs Black {fg.blackElo}{" "}
                      <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                        (gap {Math.abs(fg.whiteElo - fg.blackElo)})
                      </span>
                    </div>
                    <div className="game-date">
                      {fg.ucis.length} plies · {qCount} Queen comments · {fg.result}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    onClick={() => onWatchGame(fg, firstQueenPly)}
                  >
                    Watch ▶
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Farmed Queen Highlights (click any move to jump directly to that ply in the full game!) */}
      {queenRows.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <div className="panel-header" style={{ marginBottom: 6 }}>
            <span className="field-label">Queen Commentary Moments (click to jump)</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 200, overflowY: "auto" }}>
            {[...queenRows].reverse().slice(0, 25).map((r, idx) => {
              const parentGame = farmedGames.find((g) => g.gameId === r.game_id);
              return (
                <button
                  key={`${r.game_id}-${r.ply}-${idx}`}
                  type="button"
                  className="game-item"
                  style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                  onClick={() => {
                    if (parentGame) onWatchGame(parentGame, r.ply);
                  }}
                >
                  <div className="game-meta">
                    <div className="game-title" style={{ fontFamily: "var(--font-mono)" }}>
                      {r.move_num}
                      {r.side === "White" ? "." : "…"} {r.move_san}{" "}
                      <span style={{ color: "var(--text-muted)" }}>
                        [{r.classification}] {r.eval_white} · SF:{r.sf_best_san} · Q:{r.queen_best_san}
                        {String(r.queen_agrees_sf).toLowerCase() === "true" ? " ✓" : " ≠"}
                      </span>
                    </div>
                    <div className="game-date">
                      W{r.white_elo} vs B{r.black_elo} · {r.queen_explanation.slice(0, 88)}…
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Settings accordion (Elo range + Google Sheets webhook) */}
      <details className="queen-drawer" open={!running}>
        <summary>
          <span>Farm Settings &amp; Google Sheets Sync</span>
          <span className="eval-swing">
            {config.minElo}–{config.maxElo} Elo
          </span>
        </summary>
        <div className="queen-drawer-body">
          <div className="slider-row">
            <div className="slider-head">
              <span>Min Bot Elo</span>
              <strong style={{ fontFamily: "var(--font-mono)", color: "var(--text-primary)" }}>
                {config.minElo}
              </strong>
            </div>
            <input
              type="range"
              className="slider-input"
              min={800}
              max={2400}
              step={50}
              disabled={running}
              value={config.minElo}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                onConfigChange({ ...config, minElo: v, maxElo: Math.max(v + 100, config.maxElo) });
              }}
            />
          </div>

          <div className="slider-row">
            <div className="slider-head">
              <span>Max Bot Elo</span>
              <strong style={{ fontFamily: "var(--font-mono)", color: "var(--text-primary)" }}>
                {config.maxElo}
              </strong>
            </div>
            <input
              type="range"
              className="slider-input"
              min={1000}
              max={2500}
              step={50}
              disabled={running}
              value={config.maxElo}
              onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                onConfigChange({ ...config, maxElo: v, minElo: Math.min(config.minElo, v - 100) });
              }}
            />
          </div>

          <div className="slider-row">
            <div className="slider-head">
              <span>Min Elo Asymmetry Gap</span>
              <strong style={{ fontFamily: "var(--font-mono)", color: "var(--text-primary)" }}>
                ≥ {config.minGap} Elo
              </strong>
            </div>
            <input
              type="range"
              className="slider-input"
              min={0}
              max={800}
              step={50}
              disabled={running}
              value={config.minGap}
              onChange={(e) => onConfigChange({ ...config, minGap: parseInt(e.target.value, 10) })}
            />
          </div>

          <div className="toggle-row">
            <span>Focus Queen on mistakes &amp; sharp positions</span>
            <button
              type="button"
              className={`switch ${config.onlyInteresting ? "on" : ""}`}
              disabled={running}
              onClick={() => onConfigChange({ ...config, onlyInteresting: !config.onlyInteresting })}
              aria-label="Toggle interesting positions only"
            >
              <span className="switch-knob" />
            </button>
          </div>

          <div className="divider" style={{ margin: "6px 0" }} />

          <label className="field-label" htmlFor="sheet-webhook-input">
            Google Sheets Web App URL (live auto-append)
          </label>
          <input
            id="sheet-webhook-input"
            type="text"
            className="input input-mono"
            placeholder="https://script.google.com/macros/s/…/exec"
            value={config.sheetWebhook}
            onChange={(e) => onConfigChange({ ...config, sheetWebhook: e.target.value })}
          />
          <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", lineHeight: 1.45 }}>
            Sheet → <strong>Extensions → Apps Script</strong> → paste script →{" "}
            <strong>Deploy → Web app (Anyone)</strong> → paste <code>/exec</code> URL above.
          </div>
          <div>
            <button type="button" className="btn btn-xs" onClick={copyScript}>
              {copied ? "Copied Apps Script ✓" : "Copy Apps Script code"}
            </button>
          </div>
        </div>
      </details>
    </section>
  );
}
