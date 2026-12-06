import { buildLocalCoachReport, parseQueenOutput } from "./chessCoach";
import type {
  BridgeCapabilities,
  CoachApiSettings,
  CoachReport,
  PvLine,
  QueenParsedAnalysis,
} from "./types";

export const INVITE_CODE = "GAMBIT-2718";
export const RELAY_BRIDGE_TOPIC = "queen-board-bridge-8f3ac91d7e25";
export const RELAY_WAKE_TOPIC = "queen-board-wake-8f3ac91d7e25";
export const RELAY_STATUS_TOPIC = "queen-board-status-8f3ac91d7e25";
export const LEGACY_MODAL_ENDPOINT = "https://fngcyrus--queen-bridge-queen-web.modal.run";

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export function subscribeBridgeRelay(
  onUpdate: (state: { url: string | null; live: boolean }) => void
): () => void {
  let stopped = false;
  let lastUrl: string | null = null;
  let controller: AbortController | null = null;

  const poll = async () => {
    if (stopped) return;
    controller = new AbortController();
    try {
      const res = await fetch(`https://ntfy.sh/${RELAY_BRIDGE_TOPIC}/json?poll=true`, {
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`relay HTTP ${res.status}`);
      onUpdate({ url: lastUrl, live: true });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const handleLine = (line: string) => {
        let s = line.trim();
        if (!s) return;
        if (s.startsWith("data: ")) s = s.slice(6).trim();
        try {
          const parsed = JSON.parse(s);
          if (typeof parsed.message === "string" && /^https:\/\/.+/.test(parsed.message.trim())) {
            lastUrl = parsed.message.trim();
            onUpdate({ url: lastUrl, live: true });
          }
        } catch {
          // ignore non-json keepalives
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) handleLine(l);
      }
      handleLine(buf);
    } catch {
      // retry quietly
    }
    if (!stopped) {
      onUpdate({ url: lastUrl, live: false });
      setTimeout(poll, 5000);
    }
  };

  poll();
  return () => {
    stopped = true;
    controller?.abort();
  };
}

export function subscribeStatusRelay(onStatus: (msg: string) => void): () => void {
  let stopped = false;
  let controller: AbortController | null = null;

  const poll = async () => {
    if (stopped) return;
    controller = new AbortController();
    try {
      const res = await fetch(`https://ntfy.sh/${RELAY_STATUS_TOPIC}/json?poll=true`, {
        signal: controller.signal,
      });
      if (!res.ok || !res.body) throw new Error(`status HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (stopped) return;
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) {
          const trimmed = l.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed);
            if (typeof obj.message === "string" && obj.message.trim()) {
              onStatus(obj.message.trim());
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // retry quietly
    }
    if (!stopped) setTimeout(poll, 10000);
  };

  poll();
  return () => {
    stopped = true;
    controller?.abort();
  };
}

export async function sendWakeSignal(): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(`https://ntfy.sh/${RELAY_WAKE_TOPIC}`, {
        method: "PUT",
        body: `wake ${INVITE_CODE}`,
      });
      if (res.ok) return true;
    } catch {
      // retry
    }
    if (i < 2) await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  return false;
}

function cleanBase(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "");
}

// Global single-flight queue so the browser NEVER sends two concurrent GPU requests
// to Colab's vLLM engine (which can deadlock if hit concurrently without a server lock).
let queenGpuQueue: Promise<unknown> = Promise.resolve();

function enqueueQueenGpu<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  abortedResult: T
): Promise<T> {
  if (signal?.aborted) return Promise.resolve(abortedResult);
  const run = async (): Promise<T> => {
    if (signal?.aborted) return abortedResult;
    return fn();
  };
  const next = queenGpuQueue.then(run, run);
  queenGpuQueue = next.catch(() => {});
  return next;
}

export async function probeQueenBridge(endpoint: string): Promise<BridgeCapabilities> {
  const base = cleanBase(endpoint);
  if (!base) {
    return { ok: false, hasCoach: false, synthesizer: "none", detail: "No endpoint set" };
  }

  const started = Date.now();
  let pingOk = false;
  let hasCoach = false;
  let synthesizer = "grounded-wrapper";
  let gpu: string | undefined;

  // 1) Inspect /ping capabilities first (fast)
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    const pingRes = await fetch(`${base}/ping`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (pingRes.ok) {
      pingOk = true;
      const info = await pingRes.json();
      if (Array.isArray(info.capabilities) && info.capabilities.includes("coach")) {
        hasCoach = true;
      }
      if (typeof info.synthesizer === "string") synthesizer = info.synthesizer;
      if (typeof info.gpu === "string") gpu = info.gpu;
    }
  } catch {
    // proceed to real generation probe
  }

  // 2) Verify with a real tiny 4-token generation probe so dead/wedged bridges never show live
  const probe = await queryQueenNative(base, START_FEN, {
    prompt: "Reply with the single word: ready",
    maxTokens: 4,
    timeoutMs: 20000,
  });

  if (probe.ok) {
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    return {
      ok: true,
      hasCoach,
      synthesizer,
      gpu,
      detail: `Queen answered in ${secs}s${hasCoach ? " · /coach active" : " · native /query mode"}.`,
    };
  }

  return {
    ok: false,
    hasCoach: false,
    synthesizer: "none",
    detail: pingOk
      ? `Bridge /ping responded, but GPU /query timed out — restart Cell 3 in Colab.`
      : `No answer after ${Math.round((Date.now() - started) / 1000)}s. ${probe.error ?? ""}`.trim(),
  };
}

export async function queryQueenNative(
  endpoint: string,
  fen: string,
  options: {
    history?: string[];
    prompt?: string;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<{
  ok: boolean;
  error?: string;
  raw?: Record<string, unknown>;
  parsed?: QueenParsedAnalysis;
}> {
  const base = cleanBase(endpoint);
  if (!base) return { ok: false, error: "No Queen bridge endpoint set." };

  const timeoutMs = options.timeoutMs ?? 90000;
  const payload: Record<string, unknown> = {
    fen,
    max_tokens: options.maxTokens ?? 1024,
  };
  if (options.history && options.history.length > 0) {
    payload.history = options.history.slice(-8);
  }
  // Only send custom prompt for tiny readiness probes (<= 8 tokens).
  // For real chess analysis, omit `prompt` so Queen uses its native trained prompt!
  if (options.prompt && (options.maxTokens ?? 1024) <= 8) {
    payload.prompt = options.prompt;
  }

  // Run strictly 1-at-a-time on the Colab GPU. Once dispatched, do NOT abort the HTTP
  // socket on cursor changes so the GPU finishes cleanly and zero work is wasted!
  return enqueueQueenGpu(
    options.signal,
    async () => {
      const urls = [`${base}/query`, `${base}/analyze`];
      let lastErr = "";

      for (let i = 0; i < urls.length; i++) {
        const url = urls[i];
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);

        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: ctrl.signal,
          });
          clearTimeout(timer);

          const text = await res.text();
          if (!res.ok) {
            lastErr = `HTTP ${res.status}: ${text.slice(0, 180)}`;
            // Only try /analyze fallback if /query itself is missing (404/405)
            if (i === 0 && (res.status === 404 || res.status === 405)) {
              continue;
            }
            break;
          }
          const startIdx = text.indexOf("{");
          const data = JSON.parse(startIdx >= 0 ? text.slice(startIdx) : text);
          const explanation = String(data.explanation ?? data.text ?? data.reasoning ?? "");
          const parsed: QueenParsedAnalysis =
            data.parsed_queen && typeof data.parsed_queen === "object"
              ? data.parsed_queen
              : parseQueenOutput(explanation, fen, data.best_move_uci ?? null, data.critical_line);

          return { ok: true, raw: data, parsed };
        } catch (err) {
          clearTimeout(timer);
          if (ctrl.signal.aborted) {
            lastErr = `Colab GPU timed out (>${Math.round(timeoutMs / 1000)}s) — if Queen is stuck, restart Cell 3 in Colab.`;
          } else {
            lastErr = err instanceof Error ? err.message : String(err);
          }
          // Do NOT fall through to /analyze after a timeout or network failure!
          break;
        }
      }

      return { ok: false, error: lastErr || "Bridge request failed" };
    },
    { ok: false, error: "aborted" }
  );
}

export async function polishWithBrowserApi(
  report: CoachReport,
  settings: CoachApiSettings,
  signal?: AbortSignal
): Promise<CoachReport> {
  if (!settings.apiUrl.trim() || !settings.apiKey.trim()) return report;

  const system =
    "You are an elite, concise chess coach wrapping Queen 4B and Stockfish 19. " +
    "Polish the verified facts and Queen insights into crisp, engaging, zero-fluff coaching. " +
    "NEVER invent moves, pieces, or evaluations not present in the input facts. " +
    'Return ONLY valid JSON: {"game_state_summary": "...", "best_move_rationale": "...", "option_comparisons": [{"alt_san": "...", "comparison": "..."}]}';

  const compact = {
    turn: report.turn,
    game_state: report.game_state,
    best_move: report.best_move,
    comparisons: report.comparisons.map((c) => ({
      alt_san: c.alt_san,
      alt_eval: c.alt_eval,
      diff_label: c.diff_label,
      summary: c.summary,
    })),
    missed_opportunity: report.missed_opportunity,
    queen_gm_insights: report.queen_analysis?.key_insights ?? [],
    queen_best_move: report.queen_analysis?.best_move_san ?? null,
    queen_critical_line: report.queen_analysis?.critical_line_san ?? [],
  };

  try {
    const res = await fetch(settings.apiUrl.trim(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: settings.model.trim() || "gpt-4o-mini",
        messages: [
          { role: "system", content: system },
          { role: "user", content: JSON.stringify(compact) },
        ],
        temperature: 0.2,
        max_tokens: 450,
      }),
      signal,
    });
    if (!res.ok) return report;
    const body = await res.json();
    const content: string = body?.choices?.[0]?.message?.content ?? "";
    const s = content.indexOf("{");
    const e = content.lastIndexOf("}");
    if (s < 0 || e <= s) return report;
    const parsed = JSON.parse(content.slice(s, e + 1));

    const next: CoachReport = structuredClone(report);
    if (typeof parsed.game_state_summary === "string" && parsed.game_state_summary.trim().length >= 15) {
      next.game_state.coach_summary = parsed.game_state_summary.trim();
    }
    if (next.best_move && typeof parsed.best_move_rationale === "string" && parsed.best_move_rationale.trim().length >= 15) {
      next.best_move.rationale = parsed.best_move_rationale.trim();
    }
    if (Array.isArray(parsed.option_comparisons)) {
      const map = new Map<string, string>();
      for (const item of parsed.option_comparisons) {
        if (item?.alt_san && typeof item.comparison === "string" && item.comparison.trim().length >= 15) {
          map.set(String(item.alt_san), item.comparison.trim());
        }
      }
      for (const comp of next.comparisons) {
        const polished = map.get(comp.alt_san);
        if (polished) comp.summary = polished;
      }
    }
    next.synthesizer = `browser-api:${settings.model.trim() || "gpt-4o-mini"}`;
    return next;
  } catch {
    return report;
  }
}

export async function fetchGroundedCoaching(params: {
  endpoint: string;
  hasCoachEndpoint: boolean;
  fen: string;
  history: string[];
  pvs: PvLine[];
  prevFen?: string | null;
  lastMoveUci?: string | null;
  prevEvalCpWhite?: number | null;
  currEvalCpWhite?: number | null;
  currMateWhite?: number | null;
  prevBestUci?: string | null;
  secondBestMoverCp?: number | null;
  nullMoveThreat?: import("./types").NullMoveThreatResult | null;
  browserApiSettings?: CoachApiSettings;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; report?: CoachReport; error?: string }> {
  const base = cleanBase(params.endpoint);
  if (!base) return { ok: false, error: "No Queen endpoint" };

  // Build local causal report baseline so pv_steps, line_payoff, threat, and refutations are always preserved
  const localBaseline = buildLocalCoachReport({
    fen: params.fen,
    pvs: params.pvs,
    prevFen: params.prevFen,
    lastMoveUci: params.lastMoveUci,
    prevEvalCpWhite: params.prevEvalCpWhite,
    currEvalCpWhite: params.currEvalCpWhite,
    currMateWhite: params.currMateWhite,
    prevBestUci: params.prevBestUci,
    secondBestMoverCp: params.secondBestMoverCp,
    nullMoveThreat: params.nullMoveThreat ?? null,
  });

  // Prefer the upgraded /coach endpoint when available (serialized through single-flight GPU queue)
  if (params.hasCoachEndpoint) {
    const coachRes = await enqueueQueenGpu(
      params.signal,
      async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 90000);
        try {
          const res = await fetch(`${base}/coach`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              fen: params.fen,
              history: params.history.slice(-8),
              pvs: params.pvs,
              prev_fen: params.prevFen ?? null,
              last_move_uci: params.lastMoveUci ?? null,
              prev_eval_cp_white: params.prevEvalCpWhite ?? null,
              curr_eval_cp_white: params.currEvalCpWhite ?? null,
              curr_mate_white: params.currMateWhite ?? null,
              prev_best_uci: params.prevBestUci ?? null,
              second_best_cp_mover: params.secondBestMoverCp ?? null,
              include_queen: true,
              use_synthesizer: true,
              max_tokens: 768,
            }),
            signal: ctrl.signal,
          });
          clearTimeout(timer);
          if (!res.ok) return { ok: false as const, status: res.status };
          const report = (await res.json()) as CoachReport;
          return { ok: true as const, report };
        } catch {
          clearTimeout(timer);
          return { ok: false as const, status: 0 };
        }
      },
      { ok: false as const, status: -1 }
    );

    if (coachRes.status === -1) return { ok: false, error: "aborted" };
    if (coachRes.ok) {
      let report = coachRes.report;
      // Merge rich client-side causal PV steps, threat & refutation lines into bridge response
      report.game_state.threat = report.game_state.threat ?? localBaseline.game_state.threat;
      if (report.best_move && localBaseline.best_move) {
        report.best_move.pv_steps = report.best_move.pv_steps ?? localBaseline.best_move.pv_steps;
        report.best_move.line_payoff = report.best_move.line_payoff ?? localBaseline.best_move.line_payoff;
        report.best_move.stops_threat = report.best_move.stops_threat ?? localBaseline.best_move.stops_threat;
      }
      report.comparisons = report.comparisons.map((c, idx) => ({
        ...c,
        refutation: c.refutation ?? localBaseline.comparisons[idx]?.refutation ?? null,
      }));
      if (params.browserApiSettings?.apiKey && report.synthesizer === "grounded-wrapper") {
        report = await polishWithBrowserApi(report, params.browserApiSettings, params.signal);
      }
      return { ok: true, report };
    }
    if (coachRes.status !== 404 && coachRes.status !== 405) {
      return {
        ok: false,
        error:
          coachRes.status === 0
            ? "Colab GPU timed out (>90s) — if Queen is stuck, restart Cell 3 in Colab."
            : `Bridge /coach returned HTTP ${coachRes.status}`,
      };
    }
  }

  // Compatibility path for existing Colab bridge (POST /query without custom prompt poisoning!)
  const qRes = await queryQueenNative(base, params.fen, {
    history: params.history.slice(-8),
    maxTokens: 768,
    timeoutMs: 90000,
    signal: params.signal,
  });

  if (!qRes.ok) {
    return { ok: false, error: qRes.error };
  }

  let report = buildLocalCoachReport({
    fen: params.fen,
    pvs: params.pvs,
    prevFen: params.prevFen,
    lastMoveUci: params.lastMoveUci,
    prevEvalCpWhite: params.prevEvalCpWhite,
    currEvalCpWhite: params.currEvalCpWhite,
    currMateWhite: params.currMateWhite,
    prevBestUci: params.prevBestUci,
    secondBestMoverCp: params.secondBestMoverCp,
    queenParsed: qRes.parsed ?? null,
    nullMoveThreat: params.nullMoveThreat ?? null,
  });

  if (params.browserApiSettings?.apiKey) {
    report = await polishWithBrowserApi(report, params.browserApiSettings, params.signal);
  }

  return { ok: true, report };
}
