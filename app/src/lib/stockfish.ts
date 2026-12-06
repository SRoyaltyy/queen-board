import { Chess } from "chess.js";
import type { EngineAnalysisResult, NullMoveThreatResult, PvLine } from "./types";

interface ActiveSearch {
  resolve: (res: EngineAnalysisResult) => void;
  lines: Map<number, PvLine>;
  depth: number;
}

let worker: Worker | null = null;
let readyPromise: Promise<void> | null = null;
let uciResolver: (() => void) | null = null;
let readyResolver: (() => void) | null = null;
let activeSearch: ActiveSearch | null = null;
let queue: Promise<unknown> = Promise.resolve();

function scoreValue(line: PvLine): number {
  if (line.mate !== null) {
    return line.mate > 0 ? 100000 - line.mate * 100 : -100000 + Math.abs(line.mate) * 100;
  }
  return line.cp;
}

function handleMessage(raw: string): void {
  if (raw === "uciok") {
    uciResolver?.();
    return;
  }
  if (raw === "readyok") {
    readyResolver?.();
    return;
  }
  if (!activeSearch) return;

  if (raw.startsWith("bestmove")) {
    const bestMove = raw.split(/\s+/)[1] ?? "";
    const pvs = [...activeSearch.lines.values()].sort((a, b) => scoreValue(b) - scoreValue(a));
    const finished = activeSearch;
    activeSearch = null;
    finished.resolve({ bestMove, pvs, depth: finished.depth });
    return;
  }

  const m = raw.match(
    /depth (\d+)\s+.*multipv (\d+)\s+score (cp|mate) (-?\d+).*?\bpv\s+([a-h][1-8][a-h][1-8][qrbn]?(?:\s+[a-h][1-8][a-h][1-8][qrbn]?)*)/
  );
  if (m) {
    const depth = parseInt(m[1], 10);
    const multipv = parseInt(m[2], 10);
    const scoreKind = m[3];
    const scoreNum = parseInt(m[4], 10);
    const pvMoves = m[5].trim().split(/\s+/);
    const firstMove = pvMoves[0] ?? "";
    if (!firstMove) return;

    activeSearch.depth = Math.max(activeSearch.depth, depth);
    activeSearch.lines.set(multipv, {
      move: firstMove,
      pv: pvMoves,
      cp:
        scoreKind === "cp"
          ? scoreNum
          : scoreNum > 0
            ? 100000 - scoreNum * 100
            : -100000 + Math.abs(scoreNum) * 100,
      mate: scoreKind === "mate" ? scoreNum : null,
    });
  }
}

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker("stockfish-lite.js");
    worker.onmessage = (e) => handleMessage(String(e.data));
    worker.onerror = (e) => console.error("[stockfish] worker error:", e.message);
    worker.onmessageerror = (e) => console.error("[stockfish] message error:", e);
  }
  return worker;
}

function send(cmd: string): void {
  getWorker().postMessage(cmd);
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

export async function ensureStockfishReady(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      getWorker();
      await new Promise<void>((res) => {
        uciResolver = res;
        send("uci");
      });
      await new Promise<void>((res) => {
        readyResolver = res;
        send("isready");
      });
    })();
  }
  return readyPromise;
}

function runSearch(
  fen: string,
  goCmd: string,
  multiPv: number,
  signal?: AbortSignal
): Promise<EngineAnalysisResult> {
  if (signal?.aborted) {
    return Promise.resolve({ bestMove: "", pvs: [], depth: 0 });
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      send("stop");
    };
    const wrappedResolve = (res: EngineAnalysisResult) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    activeSearch = { resolve: wrappedResolve, lines: new Map(), depth: 0 };
    signal?.addEventListener("abort", onAbort, { once: true });
    send(`setoption name MultiPV value ${multiPv}`);
    send(`position fen ${fen}`);
    send(goCmd);
  });
}

export async function analyzePosition(
  fen: string,
  movetimeMs = 850,
  multiPv = 3,
  signal?: AbortSignal
): Promise<EngineAnalysisResult> {
  if (signal?.aborted) return { bestMove: "", pvs: [], depth: 0 };
  await ensureStockfishReady();
  if (signal?.aborted) return { bestMove: "", pvs: [], depth: 0 };
  return enqueue(() => {
    if (signal?.aborted) return Promise.resolve({ bestMove: "", pvs: [], depth: 0 });
    send("setoption name UCI_LimitStrength value false");
    return runSearch(fen, `go movetime ${movetimeMs}`, multiPv, signal);
  });
}

/**
 * Null-Move Threat Probe: flips side-to-move in the FEN (when not in check)
 * and runs a fast Stockfish search to prove what the opponent threatens if we pass.
 */
export async function analyzeNullMoveThreat(
  fen: string,
  movetimeMs = 240,
  signal?: AbortSignal
): Promise<NullMoveThreatResult | null> {
  try {
    if (signal?.aborted) return null;
    const board = new Chess(fen);
    if (board.isGameOver() || board.isCheck()) return null;

    const parts = fen.split(" ");
    parts[1] = parts[1] === "w" ? "b" : "w";
    parts[3] = "-"; // clear en passant on null move
    const flippedFen = parts.join(" ");

    // Validate flipped FEN is legal (opponent king cannot already be in check)
    const flipped = new Chess(flippedFen);
    if (flipped.isGameOver()) return null;

    await ensureStockfishReady();
    if (signal?.aborted) return null;
    const res = await enqueue(() => {
      if (signal?.aborted) return Promise.resolve({ bestMove: "", pvs: [], depth: 0 });
      send("setoption name UCI_LimitStrength value false");
      return runSearch(flippedFen, `go movetime ${movetimeMs}`, 1, signal);
    });
    if (signal?.aborted) return null;

    const top = res.pvs[0];
    if (!top || !top.move || top.move === "(none)") return null;
    return {
      uci: top.move,
      pv: top.pv,
      cpOpp: top.cp,
      mateOpp: top.mate,
    };
  } catch {
    return null;
  }
}

export async function computeBotMove(
  fen: string,
  elo: number,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) return "";
  await ensureStockfishReady();
  if (signal?.aborted) return "";
  const moveTime = elo < 900 ? 200 : elo < 1400 ? 350 : elo < 1900 ? 600 : elo < 2400 ? 900 : 1200;
  const res = await enqueue(() => {
    if (signal?.aborted) return Promise.resolve({ bestMove: "", pvs: [], depth: 0 });
    if (elo >= 1320) {
      send("setoption name UCI_LimitStrength value true");
      send(`setoption name UCI_Elo value ${Math.min(3190, elo)}`);
    } else {
      send("setoption name UCI_LimitStrength value false");
      const skill = Math.max(0, Math.min(20, Math.round(((elo - 400) / 920) * 20)));
      send(`setoption name Skill Level value ${skill}`);
    }
    return runSearch(fen, `go movetime ${moveTime}`, 1, signal);
  });
  return res.bestMove;
}
