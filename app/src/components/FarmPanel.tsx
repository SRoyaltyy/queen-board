import { useState } from "react";
import { APPS_SCRIPT_SNIPPET, downloadFarmCsv, type FarmRow } from "../lib/farmLogger";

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
  rows,
  syncedCount,
  queenOnline,
  config,
  onConfigChange,
  onStart,
  onStop,
  onClearRows,
  onInspectFen,
}: {
  running: boolean;
  statusText: string;
  currentMatch: { gameId: string; whiteElo: number; blackElo: number; ply: number } | null;
  gamesCompleted: number;
  rows: FarmRow[];
  syncedCount: number;
  queenOnline: boolean;
  config: FarmConfig;
  onConfigChange: (next: FarmConfig) => void;
  onStart: () => void;
  onStop: () => void;
  onClearRows: () => void;
  onInspectFen: (fen: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const queenRows = rows.filter((r) => Boolean(r.queen_best_san));
  const agreeCount = queenRows.filter((r) => r.queen_agrees_sf === "true").length;
  const agreePct = queenRows.length > 0 ? Math.round((agreeCount / queenRows.length) * 100) : null;

  const copyScript = async () => {
    try {
      await navigator.clipboard.writeText(APPS_SCRIPT_SNIPPET);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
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

      <p className="field-hint" style={{ marginBottom: 12 }}>
        Runs continuous asymmetric Stockfish-vs-Stockfish games (random 1000–2500 Elo) to create
        realistic mistakes &amp; imbalances, logging Stockfish Top-3 notation lines side-by-side
        with Queen 4B&apos;s commentary to Google Sheets / CSV.
      </p>

      {/* Asymmetric Elo range controls */}
      <div className="coach-section" style={{ marginBottom: 10 }}>
        <div className="slider-row" style={{ marginBottom: 8 }}>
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

        <div className="slider-row" style={{ marginBottom: 8 }}>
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

        <div className="slider-row" style={{ marginBottom: 10 }}>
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
      </div>

      {/* Google Sheets Webhook setup */}
      <div className="field-group">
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
        <details style={{ marginTop: 4 }}>
          <summary style={{ cursor: "pointer", fontSize: "0.73rem", color: "var(--text-muted)" }}>
            60-second Google Sheets setup (works with any Google account)
          </summary>
          <div style={{ marginTop: 6, fontSize: "0.73rem", color: "var(--text-secondary)", lineHeight: 1.5 }}>
            1. Open a new Google Sheet → <strong>Extensions → Apps Script</strong>.<br />
            2. Paste the logger script → <strong>Deploy → New deployment → Web app</strong>.<br />
            3. Set <em>Who has access</em> to <strong>Anyone</strong>, click Deploy, and paste the{" "}
            <code>/exec</code> URL above.
            <div style={{ marginTop: 6 }}>
              <button type="button" className="btn btn-xs" onClick={copyScript}>
                {copied ? "Copied Apps Script ✓" : "Copy Apps Script code"}
              </button>
            </div>
          </div>
        </details>
      </div>

      {/* Start / Stop & Export buttons */}
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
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
      </div>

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
            {gamesCompleted} games · {rows.length} rows
          </div>
          <div>
            {agreePct !== null ? `Queen=SF ${agreePct}%` : ""}
            {syncedCount > 0 ? ` · Sheets ${syncedCount}` : ""}
          </div>
        </div>
      </div>

      {/* Live Farmed Moves Log */}
      {rows.length > 0 && (
        <div>
          <div className="panel-header" style={{ marginBottom: 6 }}>
            <span className="field-label">Recent Farmed Moves (click to inspect)</span>
            <button type="button" className="btn btn-xs" onClick={onClearRows} disabled={running}>
              Clear
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280, overflowY: "auto" }}>
            {[...rows].reverse().slice(0, 40).map((r, idx) => (
              <button
                key={`${r.game_id}-${r.ply}-${idx}`}
                type="button"
                className="game-item"
                style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                onClick={() => onInspectFen(r.fen)}
              >
                <div className="game-meta">
                  <div className="game-title" style={{ fontFamily: "var(--font-mono)" }}>
                    {r.move_num}
                    {r.side === "White" ? "." : "…"} {r.move_san}{" "}
                    <span style={{ color: "var(--text-muted)" }}>
                      [{r.classification}] {r.eval_white} · SF:{r.sf_best_san}
                      {r.queen_best_san ? ` · Q:${r.queen_best_san}` : ""}
                    </span>
                  </div>
                  <div className="game-date">
                    W{r.white_elo} vs B{r.black_elo}
                    {r.queen_explanation
                      ? ` · ${r.queen_explanation.slice(0, 72)}…`
                      : ` · ${r.sf_line_1}`}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
