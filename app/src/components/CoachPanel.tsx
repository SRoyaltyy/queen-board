import { useEffect, useState } from "react";
import { expectedWinrate, formatEvalWhite } from "../lib/chessCoach";
import type { CoachReport, MoveLabel, PvStep } from "../lib/types";

const DANGER_TAGS = new Set([
  "Lost castling",
  "Exposed king",
  "Blocks own pieces",
  "Hanging target",
  "No compensation",
]);

function coachAvatar(label?: MoveLabel): string {
  switch (label) {
    case "brilliant":
      return "./coach/astonished.png";
    case "great":
    case "best":
      return "./coach/smile.png";
    case "inaccuracy":
    case "mistake":
    case "blunder":
      return "./coach/frown.png";
    default:
      return "./coach/neutral.png";
  }
}

export function CoachPanel({
  report,
  cpWhite,
  mateWhite,
  depth,
  engineState,
  botThinking,
  mode,
  setMode,
  botElo,
  setBotElo,
  arrowsOn,
  setArrowsOn,
  queenLiveEnabled,
  setQueenLiveEnabled,
  queenOnline,
  queenChecking,
  queenThinking,
  queenError,
  queenStatus,
  queenStatusFresh,
  onWakeQueen,
  onPlayUci,
  onHoverMove,
  onHoverThreat,
  activePreviewStep,
  pinnedPreviewStep,
  onHoverPvStep,
  onPinPvStep,
}: {
  report: CoachReport | null;
  cpWhite: number | null;
  mateWhite: number | null;
  depth: number;
  engineState: "off" | "boot" | "thinking" | "ready";
  botThinking: boolean;
  mode: "pvp" | "bot";
  setMode: (m: "pvp" | "bot") => void;
  botElo: number;
  setBotElo: (elo: number) => void;
  arrowsOn: boolean;
  setArrowsOn: (v: boolean) => void;
  queenLiveEnabled: boolean;
  setQueenLiveEnabled: (v: boolean) => void;
  queenOnline: boolean;
  queenChecking: boolean;
  queenThinking: boolean;
  queenError: string | null;
  queenStatus: string;
  queenStatusFresh: boolean;
  onWakeQueen: () => void;
  onPlayUci: (uci: string) => void;
  onHoverMove: (uci: string | null) => void;
  onHoverThreat: (uci: string | null) => void;
  activePreviewStep: PvStep | null;
  pinnedPreviewStep: PvStep | null;
  onHoverPvStep: (step: PvStep | null) => void;
  onPinPvStep: (step: PvStep | null) => void;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(() => {
    if (!queenThinking) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const id = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [queenThinking]);

  const waking = Boolean(queenStatus && queenStatusFresh && !/offline/i.test(queenStatus));
  const wakeBusy = /provisioning|installing|loading|opening|reconnecting|repair/i.test(queenStatus);

  const evalDisplay = formatEvalWhite(cpWhite, mateWhite);
  const winWhite =
    mateWhite !== null
      ? mateWhite > 0
        ? 100
        : 0
      : cpWhite !== null
        ? expectedWinrate(cpWhite)
        : null;
  const evalTone =
    mateWhite !== null
      ? mateWhite > 0
        ? "white"
        : "black"
      : cpWhite === null
        ? "even"
        : cpWhite > 35
          ? "white"
          : cpWhite < -35
            ? "black"
            : "even";

  const gs = report?.game_state ?? null;
  const best = report?.best_move ?? null;
  const comparisons = report?.comparisons ?? [];
  const missed = report?.missed_opportunity ?? null;
  const qAnalysis = report?.queen_analysis ?? null;

  const bestPvSteps = best?.pv_steps ?? [];
  const activeBestStep =
    (activePreviewStep && bestPvSteps.find((s) => s.fen_after === activePreviewStep.fen_after)) ??
    bestPvSteps[0] ??
    null;

  return (
    <section className="panel" aria-label="AI Chess Coach">
      {/* Header status strip */}
      <div className="panel-header">
        <h2 className="panel-title">Coach Analysis</h2>
        <div className="status-indicators">
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: "0.72rem",
              color: "var(--text-muted)",
            }}
          >
            <span
              className={`live-dot ${queenOnline ? "online" : queenChecking || waking ? "busy" : ""}`}
            />
            {queenOnline
              ? queenThinking
                ? "Queen thinking…"
                : "Queen live"
              : queenChecking
                ? "Verifying…"
                : waking
                  ? "Waking…"
                  : "Queen asleep"}
          </span>
          {!queenOnline && (
            <button
              id="wake-queen-btn"
              type="button"
              className="btn btn-xs btn-primary"
              onClick={onWakeQueen}
              disabled={wakeBusy}
              title="Wake Queen on the group Colab GPU"
            >
              {wakeBusy ? "Waking…" : "Wake"}
            </button>
          )}
          <span
            className={`engine-badge ${
              engineState === "ready" ? "ready" : engineState === "thinking" || botThinking ? "thinking" : ""
            }`}
          >
            {botThinking
              ? `Bot (${botElo})…`
              : engineState === "boot"
                ? "SF 19…"
                : engineState === "thinking"
                  ? "Analyzing…"
                  : engineState === "ready"
                    ? `SF 19 · d${depth}`
                    : "Engine off"}
          </span>
        </div>
      </div>

      {/* Eval header card */}
      <div className="eval-card">
        <div>
          <div className={`eval-score ${evalTone}`}>{evalDisplay}</div>
          <div className="eval-winrate">
            {winWhite === null
              ? "Win odds —"
              : `White ${winWhite.toFixed(1)}% · Black ${(100 - winWhite).toFixed(1)}%`}
          </div>
        </div>
        <div className="eval-meta">
          <div>depth {depth || "—"}</div>
          <div>{best ? `best ${best.san}` : ""}</div>
        </div>
      </div>

      {/* 3-SECTION STRUCTURED COACHING */}
      <div className="coach-sections">
        {/* SECTION 1: CURRENT GAME STATE */}
        <article className="coach-section" id="section-game-state">
          <div className="section-kicker">
            <span className="section-label">
              <span className="section-num">01</span>Current Game State
            </span>
            {gs?.eval_before && (
              <span className="eval-swing">
                {gs.eval_before} → {gs.eval_after}
              </span>
            )}
          </div>

          <div className="state-header">
            <img
              className="coach-avatar"
              src={coachAvatar(gs?.classification?.label)}
              alt="Coach expression"
            />
            <div className="state-title-block">
              {gs?.last_move_san && gs.classification && (
                <div className="verdict-row">
                  <span className="move-san-pill">{gs.last_move_san}</span>
                  <span
                    className="verdict-badge"
                    style={{ background: gs.classification.tone }}
                  >
                    {gs.classification.label}
                  </span>
                  {gs.classification.cp_loss > 15 && (
                    <span className="eval-swing">
                      -{(gs.classification.cp_loss / 100).toFixed(2)} pawns
                    </span>
                  )}
                </div>
              )}
              <p className="state-headline">
                {gs?.headline ?? "Play a move or load a position for structured coaching."}
              </p>
              {gs?.coach_summary && <p className="coach-summary">{gs.coach_summary}</p>}
            </div>
          </div>

          {gs && gs.tags.length > 0 && (
            <div className="chip-row">
              {gs.tags.map((tag) => (
                <span
                  key={tag}
                  className={`tag-chip ${DANGER_TAGS.has(tag) ? "danger" : "good"}`}
                >
                  {tag}
                </span>
              ))}
            </div>
          )}

          {gs && gs.bullets.length > 0 && (
            <ul className="state-bullets">
              {gs.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
          )}

          {/* Opponent's Null-Move Threat */}
          {gs?.threat && (
            <div
              className="threat-callout"
              id="opponent-threat-box"
              onMouseEnter={() => onHoverThreat(gs.threat!.uci)}
              onMouseLeave={() => onHoverThreat(null)}
            >
              <div className="threat-callout-head">
                <span>⚠ Threat if ignored: {gs.threat.san}</span>
                <span>hover to show</span>
              </div>
              <div>{gs.threat.summary}</div>
            </div>
          )}

          {missed && (
            <div className="missed-callout">
              <strong>Better was {missed.best_san}:</strong> {missed.why_better}
            </div>
          )}
        </article>

        {/* SECTION 2: BEST MOVE & STRATEGIC PLAN */}
        {best && (
          <article
            className="coach-section"
            id="section-best-move"
            onMouseEnter={() => onHoverMove(best.uci)}
            onMouseLeave={() => onHoverMove(null)}
          >
            <div className="section-kicker">
              <span className="section-label">
                <span className="section-num">02</span>Best Move &amp; Strategic Plan
              </span>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={() => onPlayUci(best.uci)}
              >
                Play {best.san}
              </button>
            </div>

            <div className="best-move-top">
              <div className="best-move-id">
                <span className="rank-dot" style={{ background: "#22c55e" }} />
                <span className="best-san">{best.san}</span>
                <span className="best-eval">{best.eval_display}</span>
              </div>
            </div>

            {best.goal_tags.length > 0 && (
              <div className="chip-row">
                {best.goal_tags.map((tag) => (
                  <span
                    key={tag}
                    className={`tag-chip ${
                      tag === "Fork" || tag === "Pin" || tag === "Stops threat" ? "good" : "goal"
                    }`}
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}

            <p className="plan-rationale">{best.rationale}</p>

            {/* Interactive Annotated Stockfish PV Chain */}
            {bestPvSteps.length > 0 && (
              <div className="pv-chain-box" id="pv-chain-box">
                <div className="pv-chain-head">
                  <span>Stockfish Line · hover or click to step board</span>
                  {pinnedPreviewStep && (
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => onPinPvStep(null)}
                    >
                      Reset board
                    </button>
                  )}
                </div>
                <div className="pv-pills">
                  {bestPvSteps.map((step) => {
                    const isActive = activePreviewStep?.fen_after === step.fen_after;
                    return (
                      <button
                        key={`${step.ply_offset}-${step.uci}`}
                        type="button"
                        className={`pv-pill ${isActive ? "active" : ""}`}
                        onMouseEnter={() => onHoverPvStep(step)}
                        onMouseLeave={() => onHoverPvStep(null)}
                        onClick={() =>
                          onPinPvStep(
                            pinnedPreviewStep?.fen_after === step.fen_after ? null : step
                          )
                        }
                        title={step.annotation}
                      >
                        {step.move_label}
                      </button>
                    );
                  })}
                </div>
                {activeBestStep && (
                  <p className="pv-step-note">
                    <strong>{activeBestStep.move_label}</strong>
                    {activeBestStep.annotation}
                  </p>
                )}
                {best.line_payoff && <p className="pv-payoff">{best.line_payoff}</p>}
              </div>
            )}

            {/* Queen 4B GM Insight */}
            {queenLiveEnabled && (queenThinking || qAnalysis || queenError) && (
              <div className="queen-insight-box">
                <div className="queen-insight-head">
                  <span>♛ Queen 4B GM Insight</span>
                  {qAnalysis?.best_move_san ? (
                    <span>
                      {best.queen_agrees
                        ? `Agrees (${qAnalysis.best_move_san})`
                        : `Prefers ${qAnalysis.best_move_san}`}
                    </span>
                  ) : queenThinking ? (
                    <span>{elapsedSec > 0 ? `${elapsedSec}s` : "running…"}</span>
                  ) : null}
                </div>
                {queenThinking && !qAnalysis ? (
                  <span>
                    Queen 4B is running a full native pass (~20–35s on L4) — instant grounded
                    coaching above is already ready.
                  </span>
                ) : queenError && !qAnalysis ? (
                  <span style={{ color: "var(--semantic-orange)" }}>
                    Queen did not respond ({queenError}) — grounded Stockfish coaching stands.
                  </span>
                ) : best.queen_insight ? (
                  <span>{best.queen_insight}</span>
                ) : (
                  <span>Queen finished analysis — expand full GM notes below.</span>
                )}
              </div>
            )}
          </article>
        )}

        {/* SECTION 3: COMPARING OPTIONS */}
        {comparisons.length > 0 && (
          <article className="coach-section" id="section-comparisons">
            <div className="section-kicker">
              <span className="section-label">
                <span className="section-num">03</span>Comparing the Options
              </span>
              <span className="eval-swing">hover line to preview</span>
            </div>

            <div className="comparison-list">
              {comparisons.map((comp, idx) => {
                const refSteps = comp.refutation?.steps ?? [];
                const activeRefStep =
                  (activePreviewStep &&
                    refSteps.find((s) => s.fen_after === activePreviewStep.fen_after)) ??
                  null;

                return (
                  <div
                    key={comp.alt_uci}
                    className="comparison-item"
                    onMouseEnter={() => onHoverMove(comp.alt_uci)}
                    onMouseLeave={() => onHoverMove(null)}
                  >
                    <div className="comparison-head">
                      <div className="comparison-left">
                        <span
                          className="rank-dot"
                          style={{ background: idx === 0 ? "#eab308" : "#94a3b8" }}
                        />
                        <span className="alt-san">{comp.alt_san}</span>
                        <span className="alt-eval">{comp.alt_eval}</span>
                        {comp.diff_label && <span className="diff-pill">{comp.diff_label}</span>}
                      </div>
                      <button
                        type="button"
                        className="btn btn-xs"
                        onClick={() => onPlayUci(comp.alt_uci)}
                      >
                        Play
                      </button>
                    </div>
                    <p className="comparison-text">{comp.summary}</p>

                    {/* Interactive Concrete Refutation Line */}
                    {refSteps.length >= 2 && (
                      <div className="refutation-box">
                        <div className="pv-pills">
                          {refSteps.map((step, sIdx) => {
                            const isActive = activePreviewStep?.fen_after === step.fen_after;
                            return (
                              <button
                                key={`${comp.alt_uci}-${step.ply_offset}`}
                                type="button"
                                className={`pv-pill ${sIdx === 1 ? "reply" : ""} ${isActive ? "active" : ""}`}
                                onMouseEnter={() => onHoverPvStep(step)}
                                onMouseLeave={() => onHoverPvStep(null)}
                                onClick={() =>
                                  onPinPvStep(
                                    pinnedPreviewStep?.fen_after === step.fen_after ? null : step
                                  )
                                }
                                title={step.annotation}
                              >
                                {step.move_label}
                              </button>
                            );
                          })}
                        </div>
                        {activeRefStep && (
                          <p className="pv-step-note">
                            <strong>{activeRefStep.move_label}</strong>
                            {activeRefStep.annotation}
                          </p>
                        )}
                      </div>
                    )}

                    {comp.queen_note && (
                      <p className="comparison-queen-note">Queen: {comp.queen_note}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </article>
        )}
      </div>

      {/* Collapsible Full Queen 4B GM Output */}
      {qAnalysis && (
        <details className="queen-drawer">
          <summary>
            <span>Queen 4B Full GM Notes (cleaned SAN)</span>
            <span className="eval-swing">{report?.synthesizer}</span>
          </summary>
          <div className="queen-drawer-body">
            <div className="queen-meta-row">
              {qAnalysis.best_move_san && <span>Best: {qAnalysis.best_move_san}</span>}
              {qAnalysis.evaluation && <span>Eval: {qAnalysis.evaluation}</span>}
            </div>
            {qAnalysis.critical_line_san.length > 0 && (
              <div className="pv-strip">
                <strong>Critical line:</strong>
                <code>{qAnalysis.critical_line_san.join(" ")}</code>
              </div>
            )}
            <p style={{ margin: 0 }}>{qAnalysis.analysis_clean}</p>
          </div>
        </details>
      )}

      {/* Compact Controls Footer */}
      <div className="controls-box">
        <div className="mode-row">
          <button
            type="button"
            className={`btn btn-sm ${mode === "pvp" ? "btn-primary" : ""}`}
            onClick={() => setMode("pvp")}
          >
            Two players
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === "bot" ? "btn-primary" : ""}`}
            onClick={() => setMode("bot")}
          >
            Play vs Stockfish
          </button>
        </div>

        {mode === "bot" && (
          <div className="slider-row">
            <div className="slider-head">
              <span>Stockfish bot strength</span>
              <strong style={{ fontFamily: "var(--font-mono)", color: "var(--text-primary)" }}>
                {botElo} Elo
              </strong>
            </div>
            <input
              type="range"
              className="slider-input"
              min={600}
              max={2850}
              step={50}
              value={botElo}
              onChange={(e) => setBotElo(parseInt(e.target.value, 10))}
            />
          </div>
        )}

        <div className="toggle-row">
          <span>Top-3 move arrows</span>
          <button
            type="button"
            className={`switch ${arrowsOn ? "on" : ""}`}
            onClick={() => setArrowsOn(!arrowsOn)}
            aria-label="Toggle move arrows"
          >
            <span className="switch-knob" />
          </button>
        </div>

        <div className="toggle-row">
          <span>Queen 4B live enrichment</span>
          <button
            type="button"
            className={`switch ${queenLiveEnabled ? "on" : ""}`}
            onClick={() => setQueenLiveEnabled(!queenLiveEnabled)}
            aria-label="Toggle Queen live enrichment"
          >
            <span className="switch-knob" />
          </button>
        </div>
      </div>
    </section>
  );
}
