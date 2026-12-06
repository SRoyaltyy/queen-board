import { Chess, type Color, type Move, type PieceSymbol, type Square } from "chess.js";
import type { NullMoveThreatResult, PvStep, ThreatInfo } from "./types";

const PIECE_NAMES: Record<PieceSymbol, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

const PIECE_VALUES: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;
const CENTER = new Set<Square>(["d4", "e4", "d5", "e5"]);

function sqCoords(sq: Square): [number, number] {
  return [sq.charCodeAt(0) - 97, parseInt(sq[1], 10) - 1];
}

function toSq(f: number, r: number): Square | null {
  if (f < 0 || f > 7 || r < 0 || r > 7) return null;
  return `${FILES[f]}${r + 1}` as Square;
}

function colorName(c: Color): "White" | "Black" {
  return c === "w" ? "White" : "Black";
}

function opposite(c: Color): Color {
  return c === "w" ? "b" : "w";
}

function tryMove(board: Chess, uci: string): Move | null {
  if (!uci || uci.length < 4) return null;
  try {
    return board.move({
      from: uci.slice(0, 2) as Square,
      to: uci.slice(2, 4) as Square,
      promotion: uci.length > 4 ? (uci[4] as PieceSymbol) : "q",
    });
  } catch {
    return null;
  }
}

/** Exact squares attacked by a single piece sitting on `from` in `board`. */
function pieceAttackedSquares(board: Chess, from: Square, piece: PieceSymbol, color: Color): Square[] {
  const [f, r] = sqCoords(from);
  const out: Square[] = [];

  if (piece === "p") {
    const dr = color === "w" ? 1 : -1;
    for (const df of [-1, 1]) {
      const sq = toSq(f + df, r + dr);
      if (sq) out.push(sq);
    }
    return out;
  }

  if (piece === "n") {
    for (const [df, dr] of [
      [-2, -1], [-2, 1], [-1, -2], [-1, 2],
      [1, -2], [1, 2], [2, -1], [2, 1],
    ]) {
      const sq = toSq(f + df, r + dr);
      if (sq) out.push(sq);
    }
    return out;
  }

  if (piece === "k") {
    for (const df of [-1, 0, 1]) {
      for (const dr of [-1, 0, 1]) {
        if (df === 0 && dr === 0) continue;
        const sq = toSq(f + df, r + dr);
        if (sq) out.push(sq);
      }
    }
    return out;
  }

  const dirs: Array<[number, number]> = [];
  if (piece === "b" || piece === "q") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
  if (piece === "r" || piece === "q") dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);

  for (const [df, dr] of dirs) {
    let nf = f + df;
    let nr = r + dr;
    while (nf >= 0 && nf <= 7 && nr >= 0 && nr <= 7) {
      const sq = toSq(nf, nr)!;
      out.push(sq);
      if (board.get(sq)) break;
      nf += df;
      nr += dr;
    }
  }
  return out;
}

/** Detect a fork / double attack delivered by the piece that just moved to `moved.to`. */
export function detectFork(after: Chess, moved: Move): string[] | null {
  const pieceAfter = after.get(moved.to);
  if (!pieceAfter) return null;
  const opp = opposite(moved.color);
  const myVal = PIECE_VALUES[pieceAfter.type];
  const attacked = pieceAttackedSquares(after, moved.to, pieceAfter.type, moved.color);

  const valuableTargets: string[] = [];
  let hasKingOrMajor = false;
  for (const sq of attacked) {
    const t = after.get(sq);
    if (!t || t.color !== opp) continue;
    const tVal = PIECE_VALUES[t.type];
    const defended = after.attackers(sq, opp).length > 0;
    if (t.type === "k") {
      valuableTargets.push(`king on ${sq}`);
      hasKingOrMajor = true;
    } else if (tVal > myVal || (!defended && tVal >= 3)) {
      valuableTargets.push(`${PIECE_NAMES[t.type]} on ${sq}`);
      if (tVal >= 5) hasKingOrMajor = true;
    } else if (!defended && t.type === "p" && hasKingOrMajor) {
      valuableTargets.push(`pawn on ${sq}`);
    }
  }

  return valuableTargets.length >= 2 ? valuableTargets.slice(0, 3) : null;
}

/** Detect a sliding pin created by a bishop, rook, or queen landing on `moved.to`. */
export function detectPin(after: Chess, moved: Move): { victim: string; anchor: string } | null {
  const p = after.get(moved.to);
  if (!p || (p.type !== "b" && p.type !== "r" && p.type !== "q")) return null;

  const opp = opposite(moved.color);
  const [f, r] = sqCoords(moved.to);
  const dirs: Array<[number, number]> = [];
  if (p.type === "b" || p.type === "q") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
  if (p.type === "r" || p.type === "q") dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);

  for (const [df, dr] of dirs) {
    let nf = f + df;
    let nr = r + dr;
    let firstEnemy: { sq: Square; type: PieceSymbol } | null = null;
    while (nf >= 0 && nf <= 7 && nr >= 0 && nr <= 7) {
      const sq = toSq(nf, nr)!;
      const cell = after.get(sq);
      if (cell) {
        if (cell.color !== opp) break;
        if (!firstEnemy) {
          if (cell.type === "k") break; // direct check, not a pin
          firstEnemy = { sq, type: cell.type };
        } else {
          // Second enemy piece behind firstEnemy along the same ray!
          const isAbsolutePin = cell.type === "k";
          const isQueenPin = cell.type === "q" && PIECE_VALUES[firstEnemy.type] < 9;
          const isRookPin = cell.type === "r" && PIECE_VALUES[firstEnemy.type] <= 3;
          if (isAbsolutePin || isQueenPin || isRookPin) {
            return {
              victim: `${PIECE_NAMES[firstEnemy.type]} on ${firstEnemy.sq}`,
              anchor: `${PIECE_NAMES[cell.type]} on ${sq}`,
            };
          }
          break;
        }
      }
      nf += df;
      nr += dr;
    }
  }
  return null;
}

/** Detect discovered check or double check delivered by `moved`. */
export function detectDiscoveredOrDoubleCheck(after: Chess, moved: Move): "double" | "discovered" | null {
  if (!after.isCheck()) return null;
  const opp = opposite(moved.color);
  let kingSq: Square | null = null;
  for (const row of after.board()) {
    for (const c of row) {
      if (c && c.type === "k" && c.color === opp) kingSq = c.square;
    }
  }
  if (!kingSq) return null;
  const checkers = after.attackers(kingSq, moved.color);
  const otherCheckers = checkers.filter((sq) => sq !== moved.to);
  if (otherCheckers.length === 0) return null;
  if (checkers.includes(moved.to)) return "double";
  return "discovered";
}

/** Count files with doubled pawns for `color`. */
function countDoubledPawnFiles(board: Chess, color: Color): number {
  const counts = new Array(8).fill(0);
  for (const row of board.board()) {
    for (const c of row) {
      if (c && c.color === color && c.type === "p") {
        counts[c.square.charCodeAt(0) - 97]++;
      }
    }
  }
  return counts.filter((n) => n >= 2).length;
}

function materialScore(board: Chess, color: Color): number {
  let score = 0;
  for (const row of board.board()) {
    for (const c of row) {
      if (!c) continue;
      const v = PIECE_VALUES[c.type];
      score += c.color === color ? v : -v;
    }
  }
  return score;
}

/** Concise 1-line causal explanation of a single move inside a PV or threat line. */
export function annotateSinglePly(
  before: Chess,
  after: Chess,
  moved: Move,
  futureMoves: Array<{ from: Square; to: Square; color: Color; piece: PieceSymbol; san: string }> = []
): string {
  const opp = opposite(moved.color);
  const oppStr = colorName(opp);

  if (after.isCheckmate()) return "Delivers checkmate!";

  const disc = detectDiscoveredOrDoubleCheck(after, moved);
  const fork = detectFork(after, moved);
  const pin = detectPin(after, moved);

  if (disc === "double") return "Double check — forces the king to move immediately.";
  if (disc === "discovered") return "Discovered check — unleashes a hidden attack with tempo.";
  if (fork) return `Forks ${oppStr}'s ${fork.join(" and ")}.`;

  if (moved.captured) {
    const wasUndefended = before.attackers(moved.to, opp).length === 0;
    const capName = `${PIECE_NAMES[moved.captured]} on ${moved.to}`;
    const doubledBefore = countDoubledPawnFiles(before, opp);
    const doubledAfter = countDoubledPawnFiles(after, opp);
    if (wasUndefended) {
      return `Wins the undefended ${oppStr.toLowerCase()} ${capName}${after.isCheck() ? " with check" : ""}.`;
    }
    if (PIECE_VALUES[moved.captured] > PIECE_VALUES[moved.piece]) {
      return `Wins material by capturing the ${capName}${after.isCheck() ? " with check" : ""}.`;
    }
    if (doubledAfter > doubledBefore) {
      return `Captures on ${moved.to} and damages ${oppStr}'s pawn structure.`;
    }
    if (CENTER.has(moved.to) && moved.piece === "p" && moved.captured === "p") {
      return `Liquidates central tension by removing the ${capName}.`;
    }
    return `Captures ${oppStr}'s ${capName}${after.isCheck() ? " with check" : ""}.`;
  }

  if (pin) {
    return `Pins ${oppStr}'s ${pin.victim} to the ${pin.anchor}.`;
  }

  if (moved.isKingsideCastle() || moved.isQueensideCastle()) {
    return `Castles ${moved.isKingsideCastle() ? "kingside" : "queenside"} for king safety and rook activation.`;
  }

  if (after.isCheck()) {
    return `Gives check on ${moved.to}, keeping the initiative.`;
  }

  // Check if this move vacates `moved.from` for a friendly piece later in the PV!
  const vacatesFor = futureMoves.find(
    (fm) => fm.color === moved.color && fm.to === moved.from && fm.from !== moved.to
  );
  if (vacatesFor) {
    return `Vacates ${moved.from} to prepare ${vacatesFor.san} (${PIECE_NAMES[vacatesFor.piece]} reroute).`;
  }

  // Check if moved piece escaped an attack
  const wasThreatened =
    before.attackers(moved.from, opp).length > 0 &&
    (before.attackers(moved.from, moved.color).length === 0 ||
      before.attackers(moved.from, opp).some((a) => {
        const ap = before.get(a);
        return ap ? PIECE_VALUES[ap.type] < PIECE_VALUES[moved.piece] : false;
      }));
  if (wasThreatened && after.attackers(moved.to, opp).length === 0) {
    return `Rescues the threatened ${PIECE_NAMES[moved.piece]} to safety on ${moved.to}.`;
  }

  // Check if move defends a previously undefended friendly piece
  for (const row of before.board()) {
    for (const c of row) {
      if (!c || c.color !== moved.color || c.type === "k" || c.square === moved.from) continue;
      const attackedBefore = before.attackers(c.square, opp).length > 0;
      const undefBefore = before.attackers(c.square, moved.color).length === 0;
      const defAfter = after.attackers(c.square, moved.color).length > 0;
      if (attackedBefore && undefBefore && defAfter) {
        return `Defends the threatened ${PIECE_NAMES[c.type]} on ${c.square}.`;
      }
    }
  }

  // Check if move attacks a valuable undefended or major enemy piece
  const newlyAttacked = pieceAttackedSquares(after, moved.to, moved.piece, moved.color).filter((sq) => {
    const t = after.get(sq);
    if (!t || t.color !== opp || t.type === "k") return false;
    return PIECE_VALUES[t.type] >= 3 || after.attackers(sq, opp).length === 0;
  });
  if (newlyAttacked.length > 0) {
    const sq = newlyAttacked[0];
    const t = after.get(sq)!;
    return `Attacks ${oppStr}'s ${PIECE_NAMES[t.type]} on ${sq}.`;
  }

  if (moved.piece === "p" && CENTER.has(moved.to)) {
    return `Claims central space on ${moved.to} and opens piece lanes.`;
  }

  if (moved.piece === "n" || moved.piece === "b") {
    const home = moved.color === "w" ? 0 : 7;
    if (sqCoords(moved.from)[1] === home) {
      return `Develops the ${PIECE_NAMES[moved.piece]} actively to ${moved.to}.`;
    }
    return `Repositions the ${PIECE_NAMES[moved.piece]} toward ${moved.to}.`;
  }

  if (moved.piece === "r") {
    return `Activates the rook on the ${moved.to[0]}-file.`;
  }

  if (moved.piece === "p") {
    return `Pushes ${moved.san} to claim space and support piece play.`;
  }

  return `Improves the ${PIECE_NAMES[moved.piece]} to ${moved.to}.`;
}

/** Replay up to 6 plies of a Stockfish PV and annotate every ply + end-of-line payoff. */
export function deconstructPvLine(
  fen: string,
  pvUcis: string[]
): { steps: PvStep[]; payoff: string } {
  if (!pvUcis || pvUcis.length === 0) return { steps: [], payoff: "" };

  const rootBoard = new Chess(fen);
  const rootTurn = rootBoard.turn();
  const rootMoveNum = parseInt(fen.split(" ")[5] || "1", 10) || 1;
  const rootMat = materialScore(rootBoard, rootTurn);
  const rootOppDoubled = countDoubledPawnFiles(rootBoard, opposite(rootTurn));

  // First pass: collect verbose moves so earlier plies can detect square vacations / reroutes
  const simPre = new Chess(fen);
  const verboseMoves: Move[] = [];
  for (const u of pvUcis.slice(0, 6)) {
    const m = tryMove(simPre, u);
    if (!m) break;
    verboseMoves.push(m);
  }

  const steps: PvStep[] = [];
  const sim = new Chess(fen);
  let moveNum = rootMoveNum;

  for (let i = 0; i < verboseMoves.length; i++) {
    const before = new Chess(sim.fen());
    const mv = tryMove(sim, pvUcis[i]);
    if (!mv) break;
    const after = new Chess(sim.fen());
    const future = verboseMoves.slice(i + 1).map((fm) => ({
      from: fm.from,
      to: fm.to,
      color: fm.color,
      piece: fm.piece,
      san: fm.san,
    }));

    const label =
      mv.color === "w" ? `${moveNum}. ${mv.san}` : `${moveNum}… ${mv.san}`;
    if (mv.color === "b") moveNum++;

    steps.push({
      ply_offset: i + 1,
      move_label: label,
      uci: pvUcis[i],
      san: mv.san,
      fen_after: after.fen(),
      from: mv.from,
      to: mv.to,
      annotation: annotateSinglePly(before, after, mv, future),
    });
  }

  if (steps.length === 0) return { steps, payoff: "" };

  // End-of-line payoff summary (comparing ply 0 vs final PV ply)
  const finalBoard = new Chess(steps[steps.length - 1].fen_after);
  const matDelta = materialScore(finalBoard, rootTurn) - rootMat;
  const oppDoubledAfter = countDoubledPawnFiles(finalBoard, opposite(rootTurn));
  const moverStr = colorName(rootTurn);
  const oppStr = colorName(opposite(rootTurn));

  const payoffs: string[] = [];
  if (finalBoard.isCheckmate()) {
    payoffs.push(`forces checkmate in ${steps.length} plies`);
  } else if (matDelta >= 3) {
    payoffs.push(`${moverStr} wins +${matDelta} material (a piece or more) by ply ${steps.length}`);
  } else if (matDelta >= 1) {
    payoffs.push(`${moverStr} comes out +${matDelta} pawn${matDelta > 1 ? "s" : ""} ahead by ply ${steps.length}`);
  } else if (matDelta <= -1) {
    payoffs.push(`minimizes material loss (${matDelta} pawns) under best defense`);
  }

  if (oppDoubledAfter > rootOppDoubled) {
    payoffs.push(`damages ${oppStr}'s pawn structure (doubled pawns)`);
  }

  // Detect piece reroute (same piece moves >= 2 times for rootTurn)
  const myMoves = verboseMoves.filter((m) => m.color === rootTurn);
  for (let i = 0; i < myMoves.length - 1; i++) {
    if (myMoves[i].to === myMoves[i + 1].from && myMoves[i].piece === myMoves[i + 1].piece) {
      payoffs.push(
        `maneuvers ${PIECE_NAMES[myMoves[i].piece]} ${myMoves[i].from} → ${myMoves[i].to} → ${myMoves[i + 1].to}`
      );
      break;
    }
  }

  const castled = myMoves.some((m) => m.isKingsideCastle() || m.isQueensideCastle());
  if (castled) payoffs.push(`secures ${moverStr}'s king via castling`);

  const payoff =
    payoffs.length > 0
      ? `Line payoff (${steps.length} plies): ${payoffs.join("; ")}.`
      : `Line payoff (${steps.length} plies): maintains initiative and active piece coordination.`;

  return { steps, payoff };
}

/** Interpret a Stockfish null-move threat probe into a concrete ThreatInfo. */
export function buildThreatInfo(
  fen: string,
  currentMoverCp: number | null,
  nullRes: NullMoveThreatResult | null
): ThreatInfo | null {
  if (!nullRes || !nullRes.uci) return null;

  const cpSwing =
    nullRes.mateOpp !== null && nullRes.mateOpp > 0
      ? 9999
      : nullRes.cpOpp + (currentMoverCp ?? 0);

  // Only surface genuinely meaningful threats (mate or >= 85cp swing if ignored)
  if (nullRes.mateOpp === null && cpSwing < 85) return null;
  if (nullRes.mateOpp !== null && nullRes.mateOpp <= 0) return null;

  try {
    const parts = fen.split(" ");
    parts[1] = parts[1] === "w" ? "b" : "w";
    parts[3] = "-";
    const flippedFen = parts.join(" ");
    const before = new Chess(flippedFen);
    const after = new Chess(flippedFen);
    const mv = tryMove(after, nullRes.uci);
    if (!mv) return null;

    const reason = annotateSinglePly(before, after, mv);
    const oppStr = colorName(before.turn());
    const pvSan: string[] = [];
    const sim = new Chess(flippedFen);
    for (const u of nullRes.pv.slice(0, 4)) {
      const m = tryMove(sim, u);
      if (!m) break;
      pvSan.push(m.san);
    }

    const summary =
      nullRes.mateOpp !== null && nullRes.mateOpp > 0
        ? `If ignored, ${oppStr} threatens ${mv.san} (forced mate in ${nullRes.mateOpp}) — ${reason.charAt(0).toLowerCase() + reason.slice(1)}`
        : `If ignored, ${oppStr} threatens ${mv.san} (${(cpSwing / 100).toFixed(1)} pawns swing) — ${reason.charAt(0).toLowerCase() + reason.slice(1)}`;

    return {
      uci: nullRes.uci,
      san: mv.san,
      pv_san: pvSan,
      cp_swing: Math.round(cpSwing),
      mate_in: nullRes.mateOpp !== null && nullRes.mateOpp > 0 ? nullRes.mateOpp : null,
      summary,
    };
  } catch {
    return null;
  }
}

/** Check if playing `moveUci` directly neutralizes `threat` (prophylaxis / defense). */
export function moveNeutralizesThreat(fen: string, moveUci: string, threat: ThreatInfo | null): boolean {
  if (!threat) return false;
  try {
    const after = new Chess(fen);
    const mv = tryMove(after, moveUci);
    if (!mv) return false;

    const tFrom = threat.uci.slice(0, 2) as Square;
    const tTo = threat.uci.slice(2, 4) as Square;

    // 1) Our move captured the threatening piece or moved the threatened piece away!
    if (mv.to === tFrom || mv.from === tTo) return true;

    // 2) Threat move is no longer legal after our move (blocked ray, pinned, check, etc.)
    const testOpp = new Chess(after.fen());
    const threatStillLegal = tryMove(testOpp, threat.uci);
    if (!threatStillLegal) return true;

    // 3) Threat aimed at capturing an undefended piece on tTo, and our move now defends tTo!
    const before = new Chess(fen);
    const wasUndef = before.attackers(tTo, mv.color).length === 0;
    const nowDef = after.attackers(tTo, mv.color).length > 0;
    if (wasUndef && nowDef) return true;

    return false;
  } catch {
    return false;
  }
}
