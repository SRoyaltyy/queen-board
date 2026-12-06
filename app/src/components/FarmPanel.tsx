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
  onSummonGame,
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
  onSummonGame: (opts?: { whiteElo?: number; blackElo?: number; commentEveryMove?: boolean }) => void;
  onStart: () => void;
  onStop: () => void;
  onClearRows: () => void;
  onWatchGame: (game: FarmedGame, startAtPly?: number) => void;
  onImportGames: (games: FarmedGame[]) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [customMatchup, setCustomMatchup] = useState(false);
  const [customWhiteElo, setCustomWhiteElo] = useState(2200);
  const [customBlackElo, setCustomBlackElo] = useState(1400);
  const [commentEveryMove, setCommentEveryMove] = useState(false);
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
        <h2 className="panel-title">Bot-vs-Bot &amp; Live Queen</h2>
        <span className={`engine-badge ${running ? "thinking" : queenOnline ? "ready" : ""}`}>
          {running ? "Live match…" : queenOnline ? "Queen live" : "Queen offline"}
        </span>
      </div>

      <p className="field-hint" style={{ marginBottom: 10 }}>
        Summon a live asymmetric bot match on demand (Queen 4B comments live in the Coach panel) or
        run continuous farming. Every game is saved below for full Chess.com-style replay (⏮ ◀ ▶ ⏭).
      </p>

      {/* Primary actions: Summon 1 Live Game vs Continuous Farm */}
      <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
        {!running ? (
          <>
            <button
              id="summon-bot-game-btn"
              type="button"
              className="btn btn-primary"
              style={{ flex: 1 }}
              onClick={() =>
                onSummonGame({
                  whiteElo: customMatchup ? customWhiteElo : undefined,
                  blackElo: customMatchup ? customBlackElo : undefined,
                  commentEveryMove,
                })
              }
            >
              ⚡ Summon Live Bot Game
            </button>
            <button
              id="start-farm-btn"
              type="button"
              className="btn"
              onClick={onStart}
              title="Run continuous back-to-back asymmetric bot games"
            >
              ▶ Continuous Farm
            </button>
          </>
        ) : (
          <button
            id="stop-farm-btn"
            type="button"
            className="btn"
            style={{ flex: 1, borderColor: "var(--semantic-red)", color: "var(--semantic-red)" }}
            onClick={onStop}
          >
            ■ Stop &amp; Replay Game
          </button>
        )}
      </div>

      {/* Quick matchup options for on-demand summon */}
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "center",
          flexWrap: "wrap",
          marginBottom: 8,
          fontSize: "0.74rem",
          color: "var(--text-secondary)",
        }}
      >
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={customMatchup}
            disabled={running}
            onChange={(e) => setCustomMatchup(e.target.checked)}
          />
          Custom Elos
        </label>
        {customMatchup && (
          <>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              W
              <input
                type="number"
                className="input input-mono"
                min={800}
                max={2600}
                step={50}
                disabled={running}
                value={customWhiteElo}
                onChange={(e) => setCustomWhiteElo(parseInt(e.target.value, 10) || 2000)}
                style={{ width: 68, padding: "2px 6px" }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              B
              <input
                type="number"
                className="input input-mono"
                min={800}
                max={2600}
                step={50}
                disabled={running}
                value={customBlackElo}
                onChange={(e) => setCustomBlackElo(parseInt(e.target.value, 10) || 1400)}
                style={{ width: 68, padding: "2px 6px" }}
              />
            </label>
          </>
        )}
        <label
          style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}
          title="Have Queen 4B comment on every move after ply 4 instead of only mistakes & sharp swings"
        >
          <input
            type="checkbox"
            checked={commentEveryMove}
            disabled={running}
            onChange={(e) => setCommentEveryMove(e.target.checked)}
          />
          Queen every move
        </label>
      </div>

      {/* Export / Import row */}
      <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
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
