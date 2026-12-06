import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square } from "chess.js";
import { ChessBoard, type BoardCell } from "./components/ChessBoard";
import { CoachPanel } from "./components/CoachPanel";
import { EvalBar } from "./components/EvalBar";
import { FarmPanel, type FarmConfig } from "./components/FarmPanel";
import { GameImport } from "./components/GameImport";
import { Gate } from "./components/Gate";
import { MovesList } from "./components/MovesList";
import { MoveStrip, type MovePairRow } from "./components/MoveStrip";
import { QueenPanel } from "./components/QueenPanel";
import {
  buildLocalCoachReport,
  CLASSIFICATION_TONES,
  classifyMove,
  formatEvalWhite,
  parseQueenOutput,
} from "./lib/chessCoach";
import {
  formatPvAsSanLine,
  pickAsymmetricElos,
  sendRowToGoogleSheet,
  type FarmedGame,
  type FarmRow,
} from "./lib/farmLogger";
import { SAMPLE_FARMED_GAME } from "./lib/sampleFarmedGame";
import { DEMO_SCENARIOS } from "./lib/gameImport";
import {
  LEGACY_MODAL_ENDPOINT,
  fetchGroundedCoaching,
  probeQueenBridge,
  queryQueenNative,
  sendWakeSignal,
  subscribeBridgeRelay,
  subscribeStatusRelay,
} from "./lib/queenBridge";
import { analyzeNullMoveThreat, analyzePosition, computeBotMove } from "./lib/stockfish";
import type {
  BridgeCapabilities,
  CoachApiSettings,
  CoachReport,
  EngineAnalysisResult,
  ImportedGame,
  MoveLabel,
  NullMoveThreatResult,
  PvLine,
  PvStep,
  QueenParsedAnalysis,
} from "./lib/types";

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function fenPosKey(fen: string): string {
  return fen.split(" ").slice(0, 3).join(" ");
}

function farmRowToQueenParsed(row: FarmRow): QueenParsedAnalysis | null {
  if (!row.queen_explanation && !row.queen_best_san) return null;
  let bestUci: string | null = null;
  if (row.queen_best_san) {
    try {
      const b = new Chess(row.fen);
      const mv = b.move(row.queen_best_san);
      if (mv) bestUci = `${mv.from}${mv.to}${mv.promotion ?? ""}`;
    } catch {
      // ignore invalid SAN
    }
  }
  const parsed = parseQueenOutput(row.queen_explanation || "", row.fen, bestUci);
  return {
    ...parsed,
    best_move_san: parsed.best_move_san ?? (row.queen_best_san || null),
    critical_line_san: row.queen_critical_line
      ? row.queen_critical_line.split(/\s+/).filter(Boolean)
      : parsed.critical_line_san,
    evaluation: row.queen_eval || parsed.evaluation,
    truncated: false,
  };
}

interface TimelineState {
  startFen: string;
  ucis: string[];
  cursor: number;
  reviewLabel: string | null;
  loadedGameId: string | null;
}

interface ReplayedPosition {
  game: Chess;
  fen: string;
  prevFen: string | null;
  lastMoveUci: string | null;
  lastMove: { from: Square; to: Square } | null;
  historyFens: string[];
  allSan: string[];
  allFens: string[];
  board: (BoardCell | null)[][];
}

function replayTimeline(tl: TimelineState): ReplayedPosition {
  const g = new Chess(tl.startFen);
  const allSan: string[] = [];
  const allFens: string[] = [];
  const fens: string[] = [g.fen()];
  let lastMove: { from: Square; to: Square } | null = null;
  let lastMoveUci: string | null = null;

  const full = new Chess(tl.startFen);
  for (const u of tl.ucis) {
    try {
      const m = full.move({
        from: u.slice(0, 2) as Square,
        to: u.slice(2, 4) as Square,
        promotion: u.length > 4 ? u[4] : "q",
      });
      if (m) {
        allSan.push(m.san);
        allFens.push(full.fen());
      } else {
        break;
      }
    } catch {
      break;
    }
  }

  const clampedCursor = Math.max(0, Math.min(tl.cursor, tl.ucis.length));
  for (let i = 0; i < clampedCursor; i++) {
    const u = tl.ucis[i];
    try {
      const m = g.move({
        from: u.slice(0, 2) as Square,
        to: u.slice(2, 4) as Square,
        promotion: u.length > 4 ? u[4] : "q",
      });
      if (!m) break;
      lastMove = { from: m.from, to: m.to };
      lastMoveUci = u;
      fens.push(g.fen());
    } catch {
      break;
    }
  }

  const fen = g.fen();
  const prevFen = fens.length >= 2 ? fens[fens.length - 2] : null;
  const historyFens = fens.slice(0, -1);

  return {
    game: g,
    fen,
    prevFen,
    lastMoveUci,
    lastMove,
    historyFens,
    allSan,
    allFens,
    board: g.board() as (BoardCell | null)[][],
  };
}

function topEvalWhite(
  fen: string,
  res: EngineAnalysisResult | undefined
): { cp: number | null; mate: number | null } {
  if (!res || res.pvs.length === 0) return { cp: null, mate: null };
  const turn = fen.split(" ")[1];
  const top = res.pvs[0];
  return {
    cp: turn === "w" ? top.cp : -top.cp,
    mate: top.mate === null ? null : turn === "w" ? top.mate : -top.mate,
  };
}

export function App() {
  const [timeline, setTimeline] = useState<TimelineState>({
    startFen: START_FEN,
    ucis: [],
    cursor: 0,
    reviewLabel: null,
    loadedGameId: null,
  });

  const pos = useMemo(() => replayTimeline(timeline), [timeline]);

  const [selected, setSelected] = useState<Square | null>(null);
  const [orientation, setOrientation] = useState<"white" | "black">("white");
  const [fenInput, setFenInput] = useState("");
  const [fenError, setFenError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"ai" | "moves" | "games" | "farm" | "queen">("ai");
  const [hoverMoveUci, setHoverMoveUci] = useState<string | null>(null);
  const [hoverThreatUci, setHoverThreatUci] = useState<string | null>(null);

  // Bot-vs-Bot Continuous Queen Farmer state
  const [farmRunning, setFarmRunning] = useState(false);
  const [farmStatus, setFarmStatus] = useState("Ready to farm asymmetric Bot-vs-Bot games");
  const [farmMatch, setFarmMatch] = useState<{
    gameId: string;
    whiteElo: number;
    blackElo: number;
    ply: number;
  } | null>(null);
  const [farmGamesCompleted, setFarmGamesCompleted] = useState(0);
  const [farmedGames, setFarmedGames] = useState<FarmedGame[]>(() => {
    try {
      const saved = localStorage.getItem("queen-farmed-games");
      if (saved) {
        const parsed = JSON.parse(saved) as FarmedGame[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return [SAMPLE_FARMED_GAME];
  });
  const [farmRows, setFarmRows] = useState<FarmRow[]>(() =>
    farmedGames.flatMap((g) => g.rows)
  );
  const [farmSyncedCount, setFarmSyncedCount] = useState(0);
  const farmedQueenByFenRef = useRef<Map<string, QueenParsedAnalysis>>(new Map());
  const [queenCacheVersion, setQueenCacheVersion] = useState(0);
  const [manualQueenTrigger, setManualQueenTrigger] = useState(0);
  const manualQueenFenRef = useRef<string | null>(null);
  const [farmConfig, setFarmConfig] = useState<FarmConfig>(() => ({
    minElo: 1000,
    maxElo: 2500,
    minGap: 250,
    onlyInteresting: true,
    skipOpeningPlies: 4,
    sheetWebhook: localStorage.getItem("queen-sheet-webhook") ?? "",
  }));
  const farmAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let added = false;
    for (const fg of farmedGames) {
      for (const r of fg.rows) {
        const key = fenPosKey(r.fen);
        if (!farmedQueenByFenRef.current.has(key)) {
          const parsed = farmRowToQueenParsed(r);
          if (parsed) {
            farmedQueenByFenRef.current.set(key, parsed);
            added = true;
          }
        }
      }
    }
    if (added) setQueenCacheVersion((v) => v + 1);
    try {
      localStorage.setItem("queen-farmed-games", JSON.stringify(farmedGames.slice(-15)));
    } catch {
      // ignore quota errors
    }
  }, [farmedGames]);

  const updateFarmConfig = useCallback((next: FarmConfig) => {
    setFarmConfig(next);
    localStorage.setItem("queen-sheet-webhook", next.sheetWebhook);
  }, []);

  // Interactive PV / Refutation board preview state
  const [hoverPvStep, setHoverPvStep] = useState<PvStep | null>(null);
  const [pinnedPvStep, setPinnedPvStep] = useState<PvStep | null>(null);
  const activePreviewStep = hoverPvStep ?? pinnedPvStep;

  // Clear preview whenever user changes position
  useEffect(() => {
    setHoverPvStep(null);
    setPinnedPvStep(null);
    setHoverThreatUci(null);
  }, [pos.fen]);

  // Mode & engine state
  const [mode, setMode] = useState<"pvp" | "bot">("pvp");
  const [botElo, setBotElo] = useState(1200);
  const [arrowsOn, setArrowsOn] = useState(true);
  const [queenLiveEnabled, setQueenLiveEnabled] = useState(true);
  const [engineState, setEngineState] = useState<"off" | "boot" | "thinking" | "ready">("off");
  const [botThinking, setBotThinking] = useState(false);

  const [pvs, setPvs] = useState<PvLine[]>([]);
  const [depth, setDepth] = useState(0);
  const [cpWhite, setCpWhite] = useState<number | null>(null);
  const [mateWhite, setMateWhite] = useState<number | null>(null);
  const [coachReport, setCoachReport] = useState<CoachReport | null>(null);
  const [plyBadges, setPlyBadges] = useState<Map<number, { label: MoveLabel; tone: string }>>(new Map());

  // Full-game fast turning-point scanner state
  const [scanningGame, setScanningGame] = useState(false);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number } | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);

  // Caches
  const evalCacheRef = useRef<Map<string, EngineAnalysisResult>>(new Map());
  const threatCacheRef = useRef<Map<string, NullMoveThreatResult | null>>(new Map());
  const queenReportCacheRef = useRef<Map<string, CoachReport>>(new Map());
  const engineBrokenRef = useRef(false);

  // Queen bridge discovery & verification
  const [relay, setRelay] = useState<{ url: string | null; live: boolean }>({ url: null, live: false });
  const [customEndpoint, setCustomEndpoint] = useState(() => localStorage.getItem("queen-endpoint") ?? "");
  const effectiveEndpoint = customEndpoint.trim() || relay.url || LEGACY_MODAL_ENDPOINT;
  const endpointRef = useRef(effectiveEndpoint);
  endpointRef.current = effectiveEndpoint;

  const [capabilities, setCapabilities] = useState<BridgeCapabilities | null>(null);
  const [queenChecking, setQueenChecking] = useState(false);
  const [queenThinking, setQueenThinking] = useState(false);
  const [queenError, setQueenError] = useState<string | null>(null);
  const [queenStatus, setQueenStatus] = useState("");
  const [queenStatusAt, setQueenStatusAt] = useState(0);

  const verifiedEndpointRef = useRef<string | null>(null);
  const blacklistRef = useRef<Set<string>>(new Set());
  const pingFailsRef = useRef(0);

  const [browserApi, setBrowserApi] = useState<CoachApiSettings>(() => ({
    apiUrl: localStorage.getItem("queen-coach-api-url") ?? "",
    apiKey: localStorage.getItem("queen-coach-api-key") ?? "",
    model: localStorage.getItem("queen-coach-api-model") ?? "gpt-4o-mini",
  }));

  const updateBrowserApi = useCallback((next: CoachApiSettings) => {
    setBrowserApi(next);
    localStorage.setItem("queen-coach-api-url", next.apiUrl);
    localStorage.setItem("queen-coach-api-key", next.apiKey);
    localStorage.setItem("queen-coach-api-model", next.model);
  }, []);

  // Auto-wake & subscribe to ntfy relays
  useEffect(() => {
    sendWakeSignal();
    const unsubBridge = subscribeBridgeRelay((state) => {
      if (state.url && blacklistRef.current.has(state.url)) {
        setRelay({ ...state, url: null });
        return;
      }
      setRelay(state);
    });
    const unsubStatus = subscribeStatusRelay((msg) => {
      setQueenStatus(msg);
      setQueenStatusAt(Date.now());
    });
    return () => {
      unsubBridge();
      unsubStatus();
    };
  }, []);

  // Verify discovered/custom Queen endpoint with live probe
  useEffect(() => {
    const ep = effectiveEndpoint.trim();
    if (!ep || ep === LEGACY_MODAL_ENDPOINT) {
      verifiedEndpointRef.current = ep || null;
      setCapabilities(null);
      setQueenChecking(false);
      return;
    }
    if (verifiedEndpointRef.current === ep) return;
    verifiedEndpointRef.current = ep;

    let cancelled = false;
    setCapabilities(null);
    setQueenChecking(true);

    (async () => {
      let result: BridgeCapabilities | null = null;
      for (let attempt = 0; attempt < 3 && !cancelled; attempt++) {
        result = await probeQueenBridge(ep);
        if (result.ok) break;
        if (!cancelled) await new Promise((r) => setTimeout(r, attempt === 0 ? 4000 : 9000));
      }
      if (cancelled) return;
      setQueenChecking(false);
      if (result?.ok) {
        setCapabilities(result);
      } else {
        setCapabilities(null);
        blacklistRef.current.add(ep);
        verifiedEndpointRef.current = null;
        setRelay((prev) => (prev.url === ep ? { ...prev, url: null } : prev));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveEndpoint]);

  // Keep Colab bridge warm while verified
  useEffect(() => {
    if (!capabilities?.ok) return;
    const nudge = () => {
      queryQueenNative(endpointRef.current, START_FEN, {
        prompt: "Reply with the single word: ready",
        maxTokens: 4,
        timeoutMs: 12000,
      }).catch(() => {});
    };
    const timer = setInterval(nudge, 150000);
    return () => clearInterval(timer);
  }, [capabilities?.ok]);

  // Periodic health check on relay URL
  useEffect(() => {
    const timer = setInterval(() => {
      if (!relay.url) {
        pingFailsRef.current = 0;
        return;
      }
      const target = relay.url;
      fetch(`${target}/ping`, { mode: "cors" })
        .then((res) => {
          if (res.ok) pingFailsRef.current = 0;
          else if (++pingFailsRef.current >= 2) {
            blacklistRef.current.add(target);
            verifiedEndpointRef.current = null;
            setCapabilities(null);
            setRelay((prev) => ({ ...prev, url: null }));
          }
        })
        .catch(() => {
          if (++pingFailsRef.current >= 2) {
            blacklistRef.current.add(target);
            verifiedEndpointRef.current = null;
            setCapabilities(null);
            setRelay((prev) => ({ ...prev, url: null }));
          }
        });
    }, 30000);
    return () => clearInterval(timer);
  }, [relay.url]);

  // Core analysis effect: Frame-0 stored Queen/eval -> Abortable Stockfish -> Null-Move Threat -> Anti-Clog Queen 4B
  useEffect(() => {
    if (engineBrokenRef.current || farmRunning) return;
    let cancelled = false;
    const queenAbort = new AbortController();
    const posKey = fenPosKey(pos.fen);
    const cacheKey = `${pos.fen}|${pos.lastMoveUci ?? ""}`;

    // 0) Frame-0 synchronous update so scrubbing NEVER freezes on stale commentary from another ply
    const preFarmedQueen = farmedQueenByFenRef.current.get(posKey) ?? null;
    const cachedQueenReport = queenReportCacheRef.current.get(cacheKey);
    const cachedPrev = pos.prevFen ? evalCacheRef.current.get(pos.prevFen) : undefined;
    const cachedCurr = evalCacheRef.current.get(pos.fen);
    const cachedThreat = threatCacheRef.current.has(pos.fen)
      ? threatCacheRef.current.get(pos.fen) ?? null
      : null;

    if (cachedCurr) {
      const currEval0 = topEvalWhite(pos.fen, cachedCurr);
      const prevEval0 = pos.prevFen ? topEvalWhite(pos.prevFen, cachedPrev) : { cp: null, mate: null };
      setEngineState("ready");
      setDepth(cachedCurr.depth);
      setPvs(cachedCurr.pvs);
      setCpWhite(currEval0.cp);
      setMateWhite(currEval0.mate);
      setCoachReport(
        cachedQueenReport ??
          buildLocalCoachReport({
            fen: pos.fen,
            pvs: cachedCurr.pvs,
            prevFen: pos.prevFen,
            lastMoveUci: pos.lastMoveUci,
            prevEvalCpWhite: prevEval0.cp,
            currEvalCpWhite: currEval0.cp,
            currMateWhite: currEval0.mate,
            prevBestUci: cachedPrev?.pvs[0]?.move ?? null,
            secondBestMoverCp: cachedPrev?.pvs[1]?.cp ?? null,
            nullMoveThreat: cachedThreat,
            queenParsed: preFarmedQueen,
          })
      );
    } else {
      // Immediately clear stale Queen commentary from previous ply (or show this ply's stored Queen in 0ms!)
      setCoachReport(
        buildLocalCoachReport({
          fen: pos.fen,
          pvs: [],
          prevFen: pos.prevFen,
          lastMoveUci: pos.lastMoveUci,
          nullMoveThreat: cachedThreat,
          queenParsed: preFarmedQueen,
        })
      );
    }

    const run = async () => {
      try {
        if (!cachedCurr) {
          setEngineState((s) => (s === "off" ? "boot" : "thinking"));
        }

        let prevRes = cachedPrev;
        if (pos.prevFen && !prevRes) {
          const r = await analyzePosition(pos.prevFen, 350, 3, queenAbort.signal);
          if (cancelled || queenAbort.signal.aborted) return;
          if (r.pvs.length > 0) {
            prevRes = r;
            evalCacheRef.current.set(pos.prevFen, r);
          }
        }

        let currRes = cachedCurr;
        if (!currRes) {
          const r = await analyzePosition(pos.fen, 700, 3, queenAbort.signal);
          if (cancelled || queenAbort.signal.aborted) return;
          if (r.pvs.length > 0) {
            currRes = r;
            evalCacheRef.current.set(pos.fen, r);
          } else {
            currRes = r;
          }
        }

        if (cancelled) return;
        setEngineState("ready");
        setDepth(currRes.depth);
        setPvs(currRes.pvs);

        const currEval = topEvalWhite(pos.fen, currRes);
        setCpWhite(currEval.cp);
        setMateWhite(currEval.mate);

        const prevEval = pos.prevFen ? topEvalWhite(pos.prevFen, prevRes) : { cp: null, mate: null };
        const prevBestUci = prevRes?.pvs[0]?.move ?? null;
        const secondBestMoverCp = prevRes?.pvs[1]?.cp ?? null;

        // 1) Instant grounded report (re-reading latest preFarmedQueen in case cache updated)
        const latestQueen = farmedQueenByFenRef.current.get(posKey) ?? null;
        let nullThreat: NullMoveThreatResult | null = threatCacheRef.current.has(pos.fen)
          ? threatCacheRef.current.get(pos.fen) ?? null
          : null;

        const baseReport =
          cachedQueenReport ??
          buildLocalCoachReport({
            fen: pos.fen,
            pvs: currRes.pvs,
            prevFen: pos.prevFen,
            lastMoveUci: pos.lastMoveUci,
            prevEvalCpWhite: prevEval.cp,
            currEvalCpWhite: currEval.cp,
            currMateWhite: currEval.mate,
            prevBestUci,
            secondBestMoverCp,
            nullMoveThreat: nullThreat,
            queenParsed: latestQueen,
          });

        setCoachReport(baseReport);

        if (timeline.cursor > 0 && baseReport.game_state.classification) {
          const cls = baseReport.game_state.classification;
          setPlyBadges((prev) => {
            const next = new Map(prev);
            next.set(timeline.cursor, { label: cls.label, tone: cls.tone });
            return next;
          });
        }

        // 2) Fast Abortable Null-Move Threat Probe (~200ms)
        if (!threatCacheRef.current.has(pos.fen)) {
          nullThreat = await analyzeNullMoveThreat(pos.fen, 200, queenAbort.signal);
          if (cancelled || queenAbort.signal.aborted) return;
          threatCacheRef.current.set(pos.fen, nullThreat);

          if (!cachedQueenReport && nullThreat) {
            const withThreat = buildLocalCoachReport({
              fen: pos.fen,
              pvs: currRes.pvs,
              prevFen: pos.prevFen,
              lastMoveUci: pos.lastMoveUci,
              prevEvalCpWhite: prevEval.cp,
              currEvalCpWhite: currEval.cp,
              currMateWhite: currEval.mate,
              prevBestUci,
              secondBestMoverCp,
              nullMoveThreat: nullThreat,
              queenParsed: latestQueen,
            });
            setCoachReport(withThreat);
          }
        }

        // 3) Single debounced Queen 4B enrichment (1.2s settle prevents clogging Colab while scrubbing)
        setQueenError(null);
        if (!cachedQueenReport && !latestQueen && capabilities?.ok && queenLiveEnabled) {
          const isManualAsk = manualQueenFenRef.current === pos.fen;
          const settleMs = isManualAsk ? 0 : 1200;
          if (settleMs > 0) {
            await new Promise((r) => setTimeout(r, settleMs));
            if (cancelled || queenAbort.signal.aborted) return;
          }
          setQueenThinking(true);
          const enriched = await fetchGroundedCoaching({
            endpoint: endpointRef.current,
            hasCoachEndpoint: capabilities.hasCoach,
            fen: pos.fen,
            history: pos.historyFens.slice(-8),
            pvs: currRes.pvs,
            prevFen: pos.prevFen,
            lastMoveUci: pos.lastMoveUci,
            prevEvalCpWhite: prevEval.cp,
            currEvalCpWhite: currEval.cp,
            currMateWhite: currEval.mate,
            prevBestUci,
            secondBestMoverCp,
            nullMoveThreat: nullThreat,
            browserApiSettings: browserApi,
            signal: queenAbort.signal,
          });
          if (enriched.ok && enriched.report) {
            if (queenReportCacheRef.current.size > 60) {
              const firstKey = queenReportCacheRef.current.keys().next().value;
              if (firstKey !== undefined) queenReportCacheRef.current.delete(firstKey);
            }
            queenReportCacheRef.current.set(cacheKey, enriched.report);

            // Permanently store Queen's commentary on this FEN & inside the loaded FarmedGame
            // even if the user stepped away while Colab was finishing!
            const qParsed = enriched.report.queen_analysis;
            if (qParsed) {
              farmedQueenByFenRef.current.set(posKey, qParsed);
              setQueenCacheVersion((v) => v + 1);

              if (timeline.loadedGameId) {
                const sfBestSan = enriched.report.best_move?.san ?? "";
                const qBestSan = qParsed.best_move_san ?? "";
                const loadedId = timeline.loadedGameId;
                setFarmedGames((prev) => {
                  const idx = prev.findIndex((g) => g.gameId === loadedId);
                  if (idx < 0) return prev;
                  const target = prev[idx];
                  const nextRows = target.rows.map((r) =>
                    fenPosKey(r.fen) === posKey
                      ? {
                          ...r,
                          queen_best_san: qBestSan,
                          queen_agrees_sf: qBestSan ? String(qBestSan === sfBestSan) : "",
                          queen_eval: qParsed.evaluation ?? "",
                          queen_critical_line: qParsed.critical_line_san.join(" "),
                          queen_explanation: qParsed.analysis_clean ?? "",
                        }
                      : r
                  );
                  const copy = [...prev];
                  copy[idx] = { ...target, rows: nextRows };
                  setFarmRows(copy.flatMap((g) => g.rows).slice(-500));
                  return copy;
                });
              }
            }
            if (!cancelled) {
              setQueenThinking(false);
              setCoachReport(enriched.report);
            }
          } else if (!cancelled) {
            setQueenThinking(false);
            if (enriched.error && enriched.error !== "aborted") {
              setQueenError(enriched.error);
            }
          }
        } else {
          setQueenThinking(false);
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Analysis failed:", err);
          engineBrokenRef.current = true;
          setEngineState("off");
          setQueenThinking(false);
        }
      }
    };

    run();
    return () => {
      cancelled = true;
      queenAbort.abort();
      setQueenThinking(false);
    };
  }, [
    pos.fen,
    pos.prevFen,
    pos.lastMoveUci,
    timeline.cursor,
    timeline.loadedGameId,
    capabilities?.ok,
    capabilities?.hasCoach,
    queenLiveEnabled,
    browserApi,
    farmRunning,
    manualQueenTrigger,
  ]);

  const stopContinuousFarm = useCallback(() => {
    farmAbortRef.current?.abort();
    farmAbortRef.current = null;
    setFarmRunning(false);
    setQueenThinking(false);
    setFarmStatus("Stopped — use ⏮ ◀ ▶ ⏭ or ← → keys to replay every move & Queen comment.");
  }, []);

  const runBotMatchLoop = useCallback(
    async (opts: {
      maxGames: number;
      whiteElo?: number;
      blackElo?: number;
      switchToCoach?: boolean;
      commentEveryMove?: boolean;
    }) => {
      if (farmRunning) return;
      scanAbortRef.current?.abort();
      const ctrl = new AbortController();
      farmAbortRef.current = ctrl;
      setFarmRunning(true);
      if (opts.switchToCoach) setActiveTab("ai");
      setFarmStatus(
        opts.maxGames === 1
          ? "Summoning live asymmetric Bot-vs-Bot match…"
          : "Starting continuous asymmetric Bot-vs-Bot farm…"
      );

      let gameNum = 0;
      try {
        while (!ctrl.signal.aborted && gameNum < opts.maxGames) {
          gameNum++;
          const [randW, randB] = pickAsymmetricElos(
            farmConfig.minElo,
            farmConfig.maxElo,
            farmConfig.minGap
          );
          const whiteElo = opts.whiteElo ?? randW;
          const blackElo = opts.blackElo ?? randB;
          const gameId = `farm-${Date.now()}-${gameNum}`;
          const g = new Chess();
          const ucis: string[] = [];
          const historyFens: string[] = [];
          const gameRows: FarmRow[] = [];
          let lastQueenPly = 0;

          setPlyBadges(new Map());
          setTimeline({
            startFen: START_FEN,
            ucis: [],
            cursor: 0,
            reviewLabel: `Bot Match: W ${whiteElo} vs B ${blackElo}`,
            loadedGameId: gameId,
          });

          let prevRes = await analyzePosition(g.fen(), 220, 3, ctrl.signal);
          if (ctrl.signal.aborted) break;
          if (prevRes.pvs.length > 0) evalCacheRef.current.set(g.fen(), prevRes);

          for (let ply = 1; ply <= 80; ply++) {
            if (ctrl.signal.aborted || g.isGameOver()) break;
            const prevFen = g.fen();
            const mover = g.turn();
            const moveNum = g.moveNumber();
            const moverElo = mover === "w" ? whiteElo : blackElo;
            setFarmMatch({ gameId, whiteElo, blackElo, ply });
            setFarmStatus(`W ${whiteElo} vs B ${blackElo} · ply ${ply} thinking…`);

            const botUci = await computeBotMove(prevFen, moverElo, ctrl.signal);
            if (ctrl.signal.aborted || !botUci || botUci === "(none)" || botUci.length < 4) break;

            const mv = g.move({
              from: botUci.slice(0, 2) as Square,
              to: botUci.slice(2, 4) as Square,
              promotion: botUci.length > 4 ? botUci[4] : "q",
            });
            if (!mv) break;

            historyFens.push(prevFen);
            ucis.push(botUci);
            const currFen = g.fen();

            setTimeline({
              startFen: START_FEN,
              ucis: [...ucis],
              cursor: ucis.length,
              reviewLabel: `Bot Match: W ${whiteElo} vs B ${blackElo}`,
              loadedGameId: gameId,
            });

            const currRes = await analyzePosition(currFen, 350, 3, ctrl.signal);
            if (ctrl.signal.aborted) break;
            if (currRes.pvs.length > 0) evalCacheRef.current.set(currFen, currRes);
            setDepth(currRes.depth);
            setPvs(currRes.pvs);

            const prevEvalW = topEvalWhite(prevFen, prevRes).cp;
            const currEvalObj = topEvalWhite(currFen, currRes);
            setCpWhite(currEvalObj.cp);
            setMateWhite(currEvalObj.mate);

            const nullThreat = await analyzeNullMoveThreat(currFen, 160, ctrl.signal);
            if (ctrl.signal.aborted) break;
            threatCacheRef.current.set(currFen, nullThreat);

            const localRep = buildLocalCoachReport({
              fen: currFen,
              pvs: currRes.pvs,
              prevFen,
              lastMoveUci: botUci,
              prevEvalCpWhite: prevEvalW,
              currEvalCpWhite: currEvalObj.cp,
              currMateWhite: currEvalObj.mate,
              prevBestUci: prevRes.pvs[0]?.move ?? null,
              secondBestMoverCp: prevRes.pvs[1]?.cp ?? null,
              nullMoveThreat: nullThreat,
            });
            setCoachReport(localRep);

            const cls = localRep.game_state.classification;
            if (cls) {
              setPlyBadges((prev) => {
                const next = new Map(prev);
                next.set(ply, { label: cls.label, tone: cls.tone });
                return next;
              });
            }

            const isSingleSpectator = opts.maxGames === 1;
            const isMistakeOrSharp =
              (cls && ["inaccuracy", "mistake", "blunder"].includes(cls.label)) ||
              Math.abs(currEvalObj.cp ?? 0) >= 150;
            const shouldQueryQueen =
              Boolean(capabilities?.ok) &&
              (Boolean(opts.commentEveryMove) ||
                (ply > farmConfig.skipOpeningPlies &&
                  (!farmConfig.onlyInteresting ||
                    isMistakeOrSharp ||
                    (isSingleSpectator && (lastQueenPly === 0 || ply - lastQueenPly >= 4)))));

            let qBest = "";
            let qEval = "";
            let qCrit = "";
            let qExpl = "";
            let qLatency: number | "" = "";

            if (shouldQueryQueen) {
              setQueenThinking(true);
              setFarmStatus(
                `W ${whiteElo} vs B ${blackElo} · ply ${ply} (${mv.san}) · ♛ Queen 4B commenting live…`
              );
              const t0 = Date.now();
              const qRes = await queryQueenNative(endpointRef.current, currFen, {
                history: historyFens.slice(-8),
                maxTokens: 768,
                timeoutMs: 75000,
                signal: ctrl.signal,
              });
              setQueenThinking(false);
              if (ctrl.signal.aborted) break;
              if (qRes.ok && qRes.parsed) {
                lastQueenPly = ply;
                qLatency = Date.now() - t0;
                qBest = qRes.parsed.best_move_san ?? "";
                qEval = qRes.parsed.evaluation ?? "";
                qCrit = qRes.parsed.critical_line_san.join(" ");
                qExpl = qRes.parsed.analysis_clean ?? "";
                farmedQueenByFenRef.current.set(fenPosKey(currFen), qRes.parsed);
                setQueenCacheVersion((v) => v + 1);

                const mergedRep = buildLocalCoachReport({
                  fen: currFen,
                  pvs: currRes.pvs,
                  prevFen,
                  lastMoveUci: botUci,
                  prevEvalCpWhite: prevEvalW,
                  currEvalCpWhite: currEvalObj.cp,
                  currMateWhite: currEvalObj.mate,
                  prevBestUci: prevRes.pvs[0]?.move ?? null,
                  secondBestMoverCp: prevRes.pvs[1]?.cp ?? null,
                  nullMoveThreat: nullThreat,
                  queenParsed: qRes.parsed,
                });
                setCoachReport(mergedRep);
              }
            }

            const sfBest = localRep.best_move?.san ?? "";
            const row: FarmRow = {
              timestamp: new Date().toISOString(),
              game_id: gameId,
              white_elo: whiteElo,
              black_elo: blackElo,
              elo_gap: Math.abs(whiteElo - blackElo),
              ply,
              move_num: moveNum,
              side: mover === "w" ? "White" : "Black",
              move_san: mv.san,
              fen: currFen,
              eval_white: formatEvalWhite(currEvalObj.cp, currEvalObj.mate),
              classification: cls?.label ?? "good",
              cp_loss: cls?.cp_loss ?? 0,
              sf_best_san: sfBest,
              sf_line_1: formatPvAsSanLine(currFen, currRes.pvs[0]),
              sf_line_2: formatPvAsSanLine(currFen, currRes.pvs[1]),
              sf_line_3: formatPvAsSanLine(currFen, currRes.pvs[2]),
              threat: localRep.game_state.threat?.summary ?? "",
              grounded_summary: `${localRep.game_state.headline} ${localRep.game_state.bullets.slice(0, 2).join(" ")}`,
              queen_best_san: qBest,
              queen_agrees_sf: qBest ? String(qBest === sfBest) : "",
              queen_eval: qEval,
              queen_critical_line: qCrit,
              queen_explanation: qExpl,
              queen_latency_ms: qLatency,
            };

            gameRows.push(row);
            setFarmRows((prev) => [...prev.slice(-499), row]);

            const gameSnapshot: FarmedGame = {
              gameId,
              whiteElo,
              blackElo,
              ucis: [...ucis],
              result: g.isCheckmate() ? (g.turn() === "w" ? "0-1" : "1-0") : g.isDraw() ? "1/2-1/2" : "*",
              rows: [...gameRows],
            };
            setFarmedGames((prev) => {
              const idx = prev.findIndex((item) => item.gameId === gameId);
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = gameSnapshot;
                return copy;
              }
              return [...prev.slice(-14), gameSnapshot];
            });

            if (farmConfig.sheetWebhook.trim()) {
              const syncRes = await sendRowToGoogleSheet(farmConfig.sheetWebhook, row);
              if (syncRes.ok) setFarmSyncedCount((c) => c + 1);
            }

            prevRes = currRes;
          }

          if (!ctrl.signal.aborted) {
            setFarmGamesCompleted((c) => c + 1);
            if (opts.maxGames === 1) {
              setFarmStatus(
                `Match complete (W ${whiteElo} vs B ${blackElo}) — saved & ready to replay with ⏮ ◀ ▶ ⏭.`
              );
            } else {
              await new Promise((r) => setTimeout(r, 600));
            }
          }
        }
      } finally {
        setQueenThinking(false);
        setFarmRunning(false);
      }
    },
    [farmRunning, farmConfig, capabilities?.ok]
  );

  const summonBotGame = useCallback(
    (opts?: { whiteElo?: number; blackElo?: number; commentEveryMove?: boolean }) => {
      void runBotMatchLoop({
        maxGames: 1,
        whiteElo: opts?.whiteElo,
        blackElo: opts?.blackElo,
        switchToCoach: true,
        commentEveryMove: opts?.commentEveryMove ?? true,
      });
    },
    [runBotMatchLoop]
  );

  const startContinuousFarm = useCallback(() => {
    void runBotMatchLoop({ maxGames: Infinity, switchToCoach: false });
  }, [runBotMatchLoop]);

  const handleWatchFarmedGame = useCallback(
    (game: FarmedGame, startAtPly?: number) => {
      if (farmRunning) stopContinuousFarm();
      scanAbortRef.current?.abort();
      queenReportCacheRef.current.clear();

      const badges = new Map<number, { label: MoveLabel; tone: string }>();
      for (const r of game.rows) {
        const parsed = farmRowToQueenParsed(r);
        if (parsed) {
          farmedQueenByFenRef.current.set(fenPosKey(r.fen), parsed);
        }
        const label = r.classification as MoveLabel;
        if (label && label in CLASSIFICATION_TONES) {
          badges.set(r.ply, { label, tone: CLASSIFICATION_TONES[label] });
        }
      }
      setQueenCacheVersion((v) => v + 1);

      const targetCursor = Math.max(
        0,
        Math.min(game.ucis.length, startAtPly ?? game.ucis.length)
      );
      setSelected(null);
      setPlyBadges(badges);
      setTimeline({
        startFen: START_FEN,
        ucis: [...game.ucis],
        cursor: targetCursor,
        reviewLabel: `Farmed: W ${game.whiteElo} vs B ${game.blackElo}`,
        loadedGameId: game.gameId,
      });
      setActiveTab("ai");
    },
    [farmRunning, stopContinuousFarm]
  );

  const handleImportFarmedGames = useCallback((imported: FarmedGame[]) => {
    if (imported.length === 0) return;
    for (const fg of imported) {
      for (const r of fg.rows) {
        const parsed = farmRowToQueenParsed(r);
        if (parsed) farmedQueenByFenRef.current.set(fenPosKey(r.fen), parsed);
      }
    }
    setFarmedGames((prev) => {
      const byId = new Map(prev.map((g) => [g.gameId, g]));
      for (const fg of imported) byId.set(fg.gameId, fg);
      const merged = Array.from(byId.values()).slice(-15);
      setFarmRows(merged.flatMap((g) => g.rows).slice(-500));
      return merged;
    });
  }, []);

  // Fast Full-Game Turning-Point Scan (130ms/ply Stockfish scan for mistakes/blunders!)
  const handleScanTurningPoints = useCallback(async () => {
    if (timeline.ucis.length === 0 || scanningGame) return;
    scanAbortRef.current?.abort();
    const ctrl = new AbortController();
    scanAbortRef.current = ctrl;
    setScanningGame(true);

    const g = new Chess(timeline.startFen);
    const fens: string[] = [g.fen()];
    for (const u of timeline.ucis) {
      try {
        const m = g.move({
          from: u.slice(0, 2) as Square,
          to: u.slice(2, 4) as Square,
          promotion: u.length > 4 ? u[4] : "q",
        });
        if (!m) break;
        fens.push(g.fen());
      } catch {
        break;
      }
    }

    const total = fens.length - 1;
    setScanProgress({ done: 0, total });

    try {
      let prevRes = evalCacheRef.current.get(fens[0]);
      if (!prevRes) {
        prevRes = await analyzePosition(fens[0], 130, 2);
        evalCacheRef.current.set(fens[0], prevRes);
      }

      for (let ply = 1; ply <= total; ply++) {
        if (ctrl.signal.aborted) break;
        let currRes = evalCacheRef.current.get(fens[ply]);
        if (!currRes) {
          currRes = await analyzePosition(fens[ply], 130, 2);
          if (ctrl.signal.aborted) break;
          evalCacheRef.current.set(fens[ply], currRes);
        }

        const prevTurn = fens[ply - 1].split(" ")[1];
        const prevEvalW = topEvalWhite(fens[ply - 1], prevRes).cp;
        const currEvalW = topEvalWhite(fens[ply], currRes).cp;
        const prevMoverCp = prevEvalW !== null ? (prevTurn === "w" ? prevEvalW : -prevEvalW) : null;
        const afterMoverCp = currEvalW !== null ? (prevTurn === "w" ? currEvalW : -currEvalW) : null;
        const cls = classifyMove(
          timeline.ucis[ply - 1],
          prevRes.pvs[0]?.move ?? null,
          prevMoverCp,
          afterMoverCp,
          prevRes.pvs[1]?.cp ?? null
        );

        setPlyBadges((prev) => {
          const next = new Map(prev);
          next.set(ply, { label: cls.label, tone: cls.tone });
          return next;
        });
        setScanProgress({ done: ply, total });
        prevRes = currRes;
      }
    } finally {
      setScanningGame(false);
    }
  }, [timeline.startFen, timeline.ucis, scanningGame]);

  const turningPointPlies = useMemo(() => {
    const out: number[] = [];
    for (const [ply, badge] of plyBadges.entries()) {
      if (badge.label === "blunder" || badge.label === "mistake" || badge.label === "inaccuracy") {
        out.push(ply);
      }
    }
    return out.sort((a, b) => a - b);
  }, [plyBadges]);

  const jumpNextTurningPoint = useCallback(() => {
    if (turningPointPlies.length === 0) return;
    const next = turningPointPlies.find((p) => p > timeline.cursor) ?? turningPointPlies[0];
    setSelected(null);
    setTimeline((prev) => ({ ...prev, cursor: next }));
  }, [turningPointPlies, timeline.cursor]);

  // Stockfish Bot reply when in bot mode
  useEffect(() => {
    const isOver = pos.game.isGameOver();
    if (
      mode !== "bot" ||
      timeline.cursor < timeline.ucis.length ||
      isOver ||
      pos.game.turn() !== "b"
    ) {
      return;
    }

    let cancelled = false;
    setBotThinking(true);
    const timer = setTimeout(() => {
      computeBotMove(pos.fen, botElo)
        .then((bestUci) => {
          if (cancelled || !bestUci || bestUci === "(none)" || bestUci.length < 4) return;
          playUci(bestUci);
        })
        .catch((e) => console.error("Bot move failed:", e))
        .finally(() => {
          if (!cancelled) setBotThinking(false);
        });
    }, 380);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      setBotThinking(false);
    };
  }, [pos.fen, mode, botElo, timeline.cursor, timeline.ucis.length]);

  const playUci = useCallback(
    (uci: string): boolean => {
      if (!uci || uci.length < 4) return false;
      const probe = new Chess(pos.fen);
      try {
        const mv = probe.move({
          from: uci.slice(0, 2) as Square,
          to: uci.slice(2, 4) as Square,
          promotion: uci.length > 4 ? uci[4] : "q",
        });
        if (!mv) return false;
      } catch {
        return false;
      }
      setSelected(null);
      setHoverMoveUci(null);
      setHoverPvStep(null);
      setPinnedPvStep(null);
      setTimeline((prev) => {
        const nextUcis = [...prev.ucis.slice(0, prev.cursor), uci];
        return {
          ...prev,
          ucis: nextUcis,
          cursor: nextUcis.length,
        };
      });
      return true;
    },
    [pos.fen]
  );

  const onSquareClick = useCallback(
    (sq: Square) => {
      if (pinnedPvStep) {
        setPinnedPvStep(null);
        return;
      }
      const piece = pos.game.get(sq);
      if (selected) {
        const legal = pos.game.moves({ square: selected, verbose: true });
        const match = legal.find((m) => m.to === sq);
        if (match) {
          const uci = `${selected}${sq}${match.promotion ? "q" : ""}`;
          playUci(uci);
          return;
        }
      }
      if (piece && piece.color === pos.game.turn()) {
        setSelected(selected === sq ? null : sq);
      } else {
        setSelected(null);
      }
    },
    [pos.game, selected, playUci, pinnedPvStep]
  );

  const legalTargets = useMemo(() => {
    if (!selected) return [];
    return pos.game.moves({ square: selected, verbose: true }).map((m) => m.to);
  }, [pos.game, selected]);

  // Display board: either live position OR hovered/pinned future PV/refutation board!
  const displayedPosition = useMemo(() => {
    if (!activePreviewStep) {
      let chk: Square | null = null;
      if (pos.game.isCheck()) {
        for (const row of pos.board) {
          for (const cell of row) {
            if (cell && cell.type === "k" && cell.color === pos.game.turn()) chk = cell.square;
          }
        }
      }
      return {
        board: pos.board,
        lastMove: pos.lastMove,
        checkSquare: chk,
        isPreviewing: false,
      };
    }

    try {
      const pg = new Chess(activePreviewStep.fen_after);
      const pBoard = pg.board() as (BoardCell | null)[][];
      let chk: Square | null = null;
      if (pg.isCheck()) {
        for (const row of pBoard) {
          for (const cell of row) {
            if (cell && cell.type === "k" && cell.color === pg.turn()) chk = cell.square;
          }
        }
      }
      return {
        board: pBoard,
        lastMove: {
          from: activePreviewStep.from as Square,
          to: activePreviewStep.to as Square,
        },
        checkSquare: chk,
        isPreviewing: true,
      };
    } catch {
      return {
        board: pos.board,
        lastMove: pos.lastMove,
        checkSquare: null,
        isPreviewing: false,
      };
    }
  }, [activePreviewStep, pos.board, pos.game, pos.lastMove]);

  const handleUndo = useCallback(() => {
    setSelected(null);
    setTimeline((prev) => {
      if (prev.cursor <= 0) return prev;
      if (prev.reviewLabel) {
        return { ...prev, cursor: prev.cursor - 1 };
      }
      const nextUcis = prev.ucis.slice(0, prev.cursor - 1);
      return { ...prev, ucis: nextUcis, cursor: nextUcis.length };
    });
  }, []);

  const handleFirst = useCallback(() => {
    if (farmRunning) stopContinuousFarm();
    setSelected(null);
    setTimeline((prev) => (prev.cursor > 0 ? { ...prev, cursor: 0 } : prev));
  }, [farmRunning, stopContinuousFarm]);

  const handlePrev = useCallback(() => {
    if (farmRunning) stopContinuousFarm();
    setSelected(null);
    setTimeline((prev) => (prev.cursor > 0 ? { ...prev, cursor: prev.cursor - 1 } : prev));
  }, [farmRunning, stopContinuousFarm]);

  const handleNext = useCallback(() => {
    if (farmRunning) stopContinuousFarm();
    setSelected(null);
    setTimeline((prev) =>
      prev.cursor < prev.ucis.length ? { ...prev, cursor: prev.cursor + 1 } : prev
    );
  }, [farmRunning, stopContinuousFarm]);

  const handleLast = useCallback(() => {
    if (farmRunning) stopContinuousFarm();
    setSelected(null);
    setTimeline((prev) =>
      prev.cursor < prev.ucis.length ? { ...prev, cursor: prev.ucis.length } : prev
    );
  }, [farmRunning, stopContinuousFarm]);

  const handleJump = useCallback(
    (ply: number) => {
      if (farmRunning) stopContinuousFarm();
      setSelected(null);
      setTimeline((prev) => ({
        ...prev,
        cursor: Math.max(0, Math.min(ply, prev.ucis.length)),
      }));
    },
    [farmRunning, stopContinuousFarm]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "Escape" && pinnedPvStep) setPinnedPvStep(null);
      else if (e.key === "Home") handleFirst();
      else if (e.key === "End") handleLast();
      else if (e.key === "ArrowLeft") handlePrev();
      else if (e.key === "ArrowRight") handleNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleFirst, handlePrev, handleNext, handleLast, pinnedPvStep]);

  const handleReset = useCallback(() => {
    if (farmRunning) stopContinuousFarm();
    scanAbortRef.current?.abort();
    setScanningGame(false);
    setScanProgress(null);
    setSelected(null);
    setFenError(null);
    setFenInput("");
    setPlyBadges(new Map());
    setTimeline({
      startFen: START_FEN,
      ucis: [],
      cursor: 0,
      reviewLabel: null,
      loadedGameId: null,
    });
  }, [farmRunning, stopContinuousFarm]);

  const handleLoadFen = useCallback(() => {
    const trimmed = fenInput.trim();
    if (!trimmed) return;
    try {
      const check = new Chess(trimmed);
      if (farmRunning) stopContinuousFarm();
      scanAbortRef.current?.abort();
      setScanningGame(false);
      setScanProgress(null);
      setFenError(null);
      setSelected(null);
      setPlyBadges(new Map());
      setTimeline({
        startFen: check.fen(),
        ucis: [],
        cursor: 0,
        reviewLabel: null,
        loadedGameId: null,
      });
    } catch {
      setFenError("Invalid FEN string");
    }
  }, [fenInput, farmRunning, stopContinuousFarm]);

  const handleLoadGame = useCallback(
    (game: ImportedGame) => {
      try {
        const parsed = new Chess();
        parsed.loadPgn(game.pgn.trim());
        const verbose = parsed.history({ verbose: true });
        const ucis = verbose.map((m) => `${m.from}${m.to}${m.promotion ?? ""}`);
        if (ucis.length === 0) return;
        if (farmRunning) stopContinuousFarm();
        scanAbortRef.current?.abort();
        setScanningGame(false);
        setScanProgress(null);
        setSelected(null);
        setFenError(null);
        setPlyBadges(new Map());
        setTimeline({
          startFen: START_FEN,
          ucis,
          cursor: ucis.length,
          reviewLabel: game.label,
          loadedGameId: game.id,
        });
        setActiveTab("ai");
      } catch {
        // ignore invalid pgn
      }
    },
    [farmRunning, stopContinuousFarm]
  );

  const pairs = useMemo<MovePairRow[]>(() => {
    const out: MovePairRow[] = [];
    for (let i = 0; i < pos.allSan.length; i += 2) {
      const wPly = i + 1;
      const bPly = i + 2;
      const wBadge = plyBadges.get(wPly);
      const bBadge = plyBadges.get(bPly);
      const wFen = pos.allFens[i];
      const bFen = pos.allFens[i + 1];
      out.push({
        n: i / 2 + 1,
        w: {
          ply: wPly,
          san: pos.allSan[i],
          label: wBadge?.label,
          tone: wBadge?.tone,
          hasQueen: Boolean(wFen && farmedQueenByFenRef.current.has(fenPosKey(wFen))),
        },
        b: pos.allSan[i + 1]
          ? {
              ply: bPly,
              san: pos.allSan[i + 1],
              label: bBadge?.label,
              tone: bBadge?.tone,
              hasQueen: Boolean(bFen && farmedQueenByFenRef.current.has(fenPosKey(bFen))),
            }
          : undefined,
      });
    }
    return out;
  }, [pos.allSan, pos.allFens, plyBadges, farmRows.length, queenCacheVersion]);

  const queenCommentPlies = useMemo<number[]>(() => {
    const out: number[] = [];
    for (let i = 0; i < pos.allFens.length; i++) {
      if (farmedQueenByFenRef.current.has(fenPosKey(pos.allFens[i]))) {
        out.push(i + 1);
      }
    }
    return out;
  }, [pos.allFens, queenCacheVersion]);

  const jumpNextQueenPly = useCallback(() => {
    if (queenCommentPlies.length === 0) return;
    const next = queenCommentPlies.find((p) => p > timeline.cursor) ?? queenCommentPlies[0];
    handleJump(next);
  }, [queenCommentPlies, timeline.cursor, handleJump]);

  const handleAskQueenNow = useCallback(() => {
    setQueenError(null);
    manualQueenFenRef.current = pos.fen;
    setManualQueenTrigger((n) => n + 1);
  }, [pos.fen]);

  const statusText = pos.game.isCheckmate()
    ? `Checkmate — ${pos.game.turn() === "w" ? "Black" : "White"} wins`
    : pos.game.isStalemate()
      ? "Stalemate — draw"
      : pos.game.isDraw()
        ? "Draw"
        : pos.game.isCheck()
          ? `${pos.game.turn() === "w" ? "White" : "Black"} to move — check!`
          : `${pos.game.turn() === "w" ? "White" : "Black"} to move`;

  const statusClass = pos.game.isCheckmate()
    ? "status-pill mate"
    : pos.game.isCheck()
      ? "status-pill check"
      : "status-pill";

  return (
    <Gate>
      <div className="app-shell">
        <div className="app-container">
          <header className="app-header">
            <div className="app-brand">
              <h1>
                <span className="gate-crown" aria-hidden="true">
                  ♛
                </span>
                Queen Board
              </h1>
            </div>
            <span className="app-model-tag">princeton-nlp/queen_pawn-8 · Grounded Coach</span>
          </header>

          <div className="workspace-grid">
            {/* LEFT COLUMN: Move Strip + Turning-Point Scanner + Board */}
            <div className="left-column">
              <MoveStrip
                pairs={pairs}
                currentPly={timeline.cursor}
                onFirst={handleFirst}
                onPrev={handlePrev}
                onNext={handleNext}
                onLast={handleLast}
                onJump={handleJump}
                canPrev={timeline.cursor > 0}
                canNext={timeline.cursor < timeline.ucis.length}
              />

              {farmRunning && farmMatch && (
                <div className="preview-banner" id="live-bot-match-banner">
                  <span>
                    <strong>● LIVE BOT MATCH</strong> · White {farmMatch.whiteElo} vs Black{" "}
                    {farmMatch.blackElo} · ply {farmMatch.ply}
                    {queenThinking ? " · ♛ Queen 4B commenting live…" : ""}
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    style={{ borderColor: "var(--semantic-red)", color: "var(--semantic-red)" }}
                    onClick={stopContinuousFarm}
                  >
                    ■ Stop &amp; Replay
                  </button>
                </div>
              )}

              {(timeline.ucis.length >= 4 || timeline.reviewLabel) && !farmRunning && (
                <div className="scan-bar">
                  <span>
                    {scanningGame && scanProgress
                      ? `Scanning game for turning points… ${scanProgress.done}/${scanProgress.total} plies`
                      : timeline.reviewLabel
                        ? `${timeline.reviewLabel}${
                            turningPointPlies.length > 0
                              ? ` · ${turningPointPlies.length} turning point${turningPointPlies.length > 1 ? "s" : ""}`
                              : ` · ${timeline.ucis.length} plies`
                          }`
                        : turningPointPlies.length > 0
                          ? `Found ${turningPointPlies.length} turning point${turningPointPlies.length > 1 ? "s" : ""} (?! / ? / ??)`
                          : `${timeline.ucis.length} plies played`}
                  </span>
                  <div className="toolbar-group">
                    <button
                      id="scan-turning-points-btn"
                      type="button"
                      className="btn btn-xs"
                      disabled={scanningGame}
                      onClick={handleScanTurningPoints}
                    >
                      {scanningGame ? "Scanning…" : "Scan turning points"}
                    </button>
                    {turningPointPlies.length > 0 && (
                      <button
                        id="next-mistake-btn"
                        type="button"
                        className="btn btn-xs btn-primary"
                        onClick={jumpNextTurningPoint}
                      >
                        Next mistake →
                      </button>
                    )}
                  </div>
                </div>
              )}

              <section className="panel" aria-label="Chess board">
                <div className="panel-header">
                  <h2 className="panel-title">Board</h2>
                  <span className={statusClass}>{statusText}</span>
                </div>

                {activePreviewStep && (
                  <div className="preview-banner" id="pv-preview-banner">
                    <span>
                      Previewing +{activePreviewStep.ply_offset} ply:{" "}
                      <strong>{activePreviewStep.move_label}</strong> — {activePreviewStep.annotation}
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => {
                        setHoverPvStep(null);
                        setPinnedPvStep(null);
                      }}
                    >
                      Reset
                    </button>
                  </div>
                )}

                <div className="board-stage">
                  <EvalBar cpWhite={cpWhite} mateWhite={mateWhite} />
                  <ChessBoard
                    board={displayedPosition.board}
                    orientation={orientation}
                    selected={selected}
                    legalTargets={legalTargets}
                    lastMove={displayedPosition.lastMove}
                    checkSquare={displayedPosition.checkSquare}
                    pvs={pvs}
                    arrowsOn={arrowsOn}
                    hoverMoveUci={hoverMoveUci}
                    threatMoveUci={hoverThreatUci}
                    isPreviewing={displayedPosition.isPreviewing}
                    onSquareClick={onSquareClick}
                  />
                </div>

                <div className="board-toolbar">
                  <div className="toolbar-group">
                    <button
                      id="undo-btn"
                      type="button"
                      className="btn btn-sm"
                      onClick={handleUndo}
                      disabled={timeline.cursor === 0}
                    >
                      Undo
                    </button>
                    <button
                      id="flip-btn"
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}
                    >
                      Flip board
                    </button>
                    <button id="new-game-btn" type="button" className="btn btn-sm" onClick={handleReset}>
                      New game
                    </button>
                  </div>
                  <div className="toolbar-group">
                    {!farmRunning ? (
                      <button
                        id="toolbar-summon-bot-btn"
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => summonBotGame()}
                        title="Summon a live asymmetric bot-vs-bot game with Queen 4B commenting live"
                      >
                        ⚡ Summon Bot Game
                      </button>
                    ) : (
                      <button
                        id="toolbar-stop-bot-btn"
                        type="button"
                        className="btn btn-sm"
                        style={{ borderColor: "var(--semantic-red)", color: "var(--semantic-red)" }}
                        onClick={stopContinuousFarm}
                      >
                        ■ Stop Bot Game
                      </button>
                    )}
                    <button
                      id="demo-ke7-btn"
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleLoadGame(DEMO_SCENARIOS[0])}
                      title="Load 1.e4 e5 2.Nf3 Ke7 blunder scenario"
                    >
                      Demo: 2…Ke7
                    </button>
                  </div>
                </div>

                <div className="fen-bar">
                  <label className="fen-label" htmlFor="fen-input">
                    Load FEN
                  </label>
                  <div className="fen-row">
                    <input
                      id="fen-input"
                      type="text"
                      className="input input-mono"
                      placeholder={START_FEN}
                      value={fenInput}
                      onChange={(e) => setFenInput(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && handleLoadFen()}
                    />
                    <button
                      id="load-fen-btn"
                      type="button"
                      className="btn btn-sm"
                      disabled={!fenInput.trim()}
                      onClick={handleLoadFen}
                    >
                      Load
                    </button>
                  </div>
                  {fenError && <p className="text-error">{fenError}</p>}
                  <p className="fen-current">{pos.fen}</p>
                </div>
              </section>
            </div>

            {/* RIGHT COLUMN: Tabs + Active Panel */}
            <aside className="right-column">
              <div className="tabs-bar" role="tablist">
                {(
                  [
                    { id: "ai", label: "Coach" },
                    { id: "moves", label: "Moves" },
                    { id: "games", label: "Games" },
                    { id: "farm", label: "Farm" },
                    { id: "queen", label: "Queen" },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    role="tab"
                    aria-selected={activeTab === t.id}
                    type="button"
                    className={`tab-btn ${activeTab === t.id ? "active" : ""}`}
                    onClick={() => setActiveTab(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {activeTab === "ai" && (
                <CoachPanel
                  report={coachReport}
                  cpWhite={cpWhite}
                  mateWhite={mateWhite}
                  depth={depth}
                  engineState={engineState}
                  botThinking={botThinking}
                  mode={mode}
                  setMode={setMode}
                  botElo={botElo}
                  setBotElo={setBotElo}
                  arrowsOn={arrowsOn}
                  setArrowsOn={setArrowsOn}
                  queenLiveEnabled={queenLiveEnabled}
                  setQueenLiveEnabled={setQueenLiveEnabled}
                  queenOnline={Boolean(capabilities?.ok)}
                  queenChecking={queenChecking}
                  queenThinking={queenThinking}
                  queenError={queenError}
                  queenStatus={queenStatus}
                  queenStatusFresh={Date.now() - queenStatusAt < 300000}
                  currentPly={timeline.cursor}
                  queenCommentPlies={queenCommentPlies}
                  onWakeQueen={() => {
                    sendWakeSignal();
                  }}
                  onAskQueenNow={handleAskQueenNow}
                  onJumpNextQueenPly={jumpNextQueenPly}
                  onPlayUci={playUci}
                  onHoverMove={setHoverMoveUci}
                  onHoverThreat={setHoverThreatUci}
                  activePreviewStep={activePreviewStep}
                  pinnedPreviewStep={pinnedPvStep}
                  onHoverPvStep={setHoverPvStep}
                  onPinPvStep={setPinnedPvStep}
                />
              )}

              {activeTab === "moves" && (
                <MovesList pairs={pairs} currentPly={timeline.cursor} onJump={handleJump} />
              )}

              {activeTab === "games" && (
                <GameImport onLoad={handleLoadGame} loadedId={timeline.loadedGameId} />
              )}

              {activeTab === "farm" && (
                <FarmPanel
                  running={farmRunning}
                  statusText={farmStatus}
                  currentMatch={farmMatch}
                  gamesCompleted={farmGamesCompleted}
                  farmedGames={farmedGames}
                  rows={farmRows}
                  syncedCount={farmSyncedCount}
                  queenOnline={Boolean(capabilities?.ok)}
                  config={farmConfig}
                  onConfigChange={updateFarmConfig}
                  onSummonGame={summonBotGame}
                  onStart={startContinuousFarm}
                  onStop={stopContinuousFarm}
                  onClearRows={() => {
                    setFarmedGames([]);
                    setFarmRows([]);
                    setFarmSyncedCount(0);
                    setFarmGamesCompleted(0);
                    farmedQueenByFenRef.current.clear();
                    try {
                      localStorage.removeItem("queen-farmed-games");
                    } catch {
                      // ignore
                    }
                  }}
                  onWatchGame={handleWatchFarmedGame}
                  onImportGames={handleImportFarmedGames}
                />
              )}

              {activeTab === "queen" && (
                <QueenPanel
                  fen={pos.fen}
                  historyFens={pos.historyFens}
                  endpoint={effectiveEndpoint}
                  onEndpointChange={setCustomEndpoint}
                  autoDiscovered={relay.url}
                  capabilities={capabilities}
                  queenChecking={queenChecking}
                  onPlayUci={playUci}
                  browserApi={browserApi}
                  onBrowserApiChange={updateBrowserApi}
                />
              )}
            </aside>
          </div>

          <footer className="app-footer">
            Grounded game-state facts, null-move threats, causal PV steps &amp; evaluations come
            from chess.js + Stockfish 19 in your browser; Queen 4B runs natively on your Colab GPU.
          </footer>
        </div>
      </div>
    </Gate>
  );
}
