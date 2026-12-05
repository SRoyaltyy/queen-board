import { useState } from "react";
import { probeQueenBridge, queryQueenNative } from "../lib/queenBridge";
import type { BridgeCapabilities, CoachApiSettings, QueenParsedAnalysis } from "../lib/types";

export function QueenPanel({
  fen,
  historyFens,
  endpoint,
  onEndpointChange,
  autoDiscovered,
  capabilities,
  queenChecking,
  onPlayUci,
  browserApi,
  onBrowserApiChange,
}: {
  fen: string;
  historyFens: string[];
  endpoint: string;
  onEndpointChange: (url: string) => void;
  autoDiscovered: string | null;
  capabilities: BridgeCapabilities | null;
  queenChecking: boolean;
  onPlayUci: (uci: string) => void;
  browserApi: CoachApiSettings;
  onBrowserApiChange: (next: CoachApiSettings) => void;
}) {
  const [probeState, setProbeState] = useState<"idle" | "pinging" | "ok" | "fail">("idle");
  const [probeMsg, setProbeMsg] = useState("");
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [queenResult, setQueenResult] = useState<QueenParsedAnalysis | null>(null);

  const runProbe = async () => {
    setProbeState("pinging");
    setProbeMsg("");
    const res = await probeQueenBridge(endpoint);
    setProbeState(res.ok ? "ok" : "fail");
    setProbeMsg(res.detail);
  };

  const askQueenNow = async () => {
    setAsking(true);
    setAskError(null);
    setQueenResult(null);
    try {
      const res = await queryQueenNative(endpoint, fen, {
        history: historyFens,
        maxTokens: 1024,
        timeoutMs: 90000,
      });
      if (res.ok && res.parsed) {
        setQueenResult(res.parsed);
      } else {
        setAskError(res.error ?? "Queen bridge did not respond.");
      }
    } finally {
      setAsking(false);
    }
  };

  const verified = Boolean(capabilities?.ok);

  return (
    <section className="panel" aria-label="Queen bridge settings">
      <div className="panel-header">
        <h2 className="panel-title">Queen Bridge &amp; Synthesizer</h2>
        <span className={`engine-badge ${verified ? "ready" : queenChecking ? "thinking" : ""}`}>
          {verified
            ? capabilities?.hasCoach
              ? "Queen + /coach live"
              : "Queen live"
            : queenChecking
              ? "Verifying…"
              : "Queen offline"}
        </span>
      </div>

      <p className="field-hint" style={{ marginBottom: 12 }}>
        {verified
          ? `Connected to Queen 4B (${capabilities?.gpu ?? "Colab GPU"} · synthesizer: ${capabilities?.synthesizer ?? "grounded-wrapper"}). Queen is called once per position using its native trained prompt + full game history so it never hallucinates openings or truncates mid-sentence.`
          : "Queen is not verified yet. Press Wake in the Coach tab or paste a custom bridge URL below."}
      </p>

      <div className="field-group">
        <label className="field-label" htmlFor="queen-endpoint-input">
          Bridge URL (auto-discovered via relay)
        </label>
        <div className="fen-row">
          <input
            id="queen-endpoint-input"
            type="text"
            className="input input-mono"
            value={endpoint}
            placeholder={autoDiscovered || "https://….trycloudflare.com"}
            onChange={(e) => {
              onEndpointChange(e.target.value);
              localStorage.setItem("queen-endpoint", e.target.value);
              setProbeState("idle");
            }}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={probeState === "pinging" || !endpoint.trim()}
            onClick={runProbe}
          >
            {probeState === "pinging" ? "Checking…" : "Check"}
          </button>
        </div>
        {probeMsg && (
          <p
            className="field-hint"
            style={{ color: probeState === "ok" ? "var(--semantic-emerald)" : "var(--semantic-red)" }}
          >
            {probeMsg}
          </p>
        )}
      </div>

      <button
        type="button"
        className="btn btn-primary"
        style={{ width: "100%" }}
        disabled={asking || !endpoint.trim()}
        onClick={askQueenNow}
      >
        {asking ? "Asking Queen 4B (native full analysis)…" : "Ask Queen 4B directly"}
      </button>

      {askError && <p className="text-error">{askError}</p>}

      {queenResult && (
        <div className="coach-section" style={{ marginTop: 12 }}>
          <div className="best-move-top" style={{ marginBottom: 8 }}>
            <div className="best-move-id">
              <span className="best-san">{queenResult.best_move_san ?? "Analysis"}</span>
              {queenResult.evaluation && <span className="eval-swing">{queenResult.evaluation}</span>}
            </div>
            {queenResult.best_move_uci && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                onClick={() => onPlayUci(queenResult.best_move_uci!)}
              >
                Play {queenResult.best_move_san}
              </button>
            )}
          </div>
          {queenResult.critical_line_san.length > 0 && (
            <div className="pv-strip" style={{ marginBottom: 8 }}>
              <strong>Critical line:</strong>
              <code>{queenResult.critical_line_san.join(" ")}</code>
            </div>
          )}
          <p className="plan-rationale" style={{ marginTop: 0 }}>
            {queenResult.analysis_clean}
          </p>
        </div>
      )}

      <div className="divider" />

      <details>
        <summary
          style={{
            cursor: "pointer",
            fontSize: "0.78rem",
            fontWeight: 600,
            color: "var(--text-secondary)",
          }}
        >
          Optional Browser Coach Synthesizer API (localStorage only)
        </summary>
        <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <p className="field-hint">
            If your Colab bridge runs without an on-GPU synthesizer, you can optionally provide any
            OpenAI-compatible chat completions endpoint to polish grounded facts + Queen insights
            into bespoke coaching prose. Stored only in this browser.
          </p>
          <input
            type="text"
            className="input input-mono"
            placeholder="https://api.openai.com/v1/chat/completions"
            value={browserApi.apiUrl}
            onChange={(e) => onBrowserApiChange({ ...browserApi, apiUrl: e.target.value })}
          />
          <input
            type="password"
            className="input input-mono"
            placeholder="API key (stored locally only)"
            value={browserApi.apiKey}
            onChange={(e) => onBrowserApiChange({ ...browserApi, apiKey: e.target.value })}
          />
          <input
            type="text"
            className="input input-mono"
            placeholder="Model (e.g. gpt-4o-mini)"
            value={browserApi.model}
            onChange={(e) => onBrowserApiChange({ ...browserApi, model: e.target.value })}
          />
        </div>
      </details>
    </section>
  );
}
