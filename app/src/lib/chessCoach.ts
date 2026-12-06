import { Chess, type Color, type Move, type PieceSymbol, type Square } from "chess.js";
import {
  buildThreatInfo,
  deconstructPvLine,
  detectDiscoveredOrDoubleCheck,
  detectFork,
  detectPin,
  moveNeutralizesThreat,
} from "./tactics";
import type {
  CandidateAnalysis,
  CoachReport,
  GameStateAnalysis,
  MissedOpportunity,
  MoveClassification,
  MoveComparison,
  MoveLabel,
  NullMoveThreatResult,
  PvLine,
  QueenParsedAnalysis,
  RefutationInfo,
  ThreatInfo,
} from "./types";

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

const PIECE_LETTER: Record<string, string> = {
  pawn: "",
  knight: "N",
  bishop: "B",
  rook: "R",
  queen: "Q",
  king: "K",
};

const CENTER_SQUARES = new Set<Square>(["d4", "e4", "d5", "e5"]);
const EXTENDED_CENTER = new Set<Square>([
  "c3", "d3", "e3", "f3",
  "c4", "d4", "e4", "f4",
  "c5", "d5", "e5", "f5",
  "c6", "d6", "e6", "f6",
]);

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;
const ALL_SQUARES: Square[] = [];
for (let r = 8; r >= 1; r--) {
  for (const f of FILES) {
    ALL_SQUARES.push(`${f}${r}` as Square);
  }
}

export const CLASSIFICATION_TONES: Record<MoveLabel, string> = {
  brilliant: "#38bdf8",
  great: "#4ade80",
  best: "#34d399",
  good: "#94a3b8",
  inaccuracy: "#facc15",
  mistake: "#fb923c",
  blunder: "#f87171",
};

export const CLASSIFICATION_GLYPHS: Record<MoveLabel, string> = {
  brilliant: "!!",
  great: "!",
  best: "✓",
  good: "",
  inaccuracy: "?!",
  mistake: "?",
  blunder: "??",
};

export function expectedWinrate(cp: number): number {
  const clamped = Math.max(-3000, Math.min(3000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

export function formatEvalWhite(cpWhite: number | null, mateWhite: number | null = null): string {
  if (mateWhite !== null) {
    return `${mateWhite > 0 ? "+M" : "-M"}${Math.abs(mateWhite)}`;
  }
  if (cpWhite === null) return "—";
  const pawns = cpWhite / 100;
  if (Math.abs(pawns) < 0.05) return "0.00";
  return `${pawns > 0 ? "+" : ""}${pawns.toFixed(2)}`;
}

function colorName(c: Color): "White" | "Black" {
  return c === "w" ? "White" : "Black";
}

function opposite(c: Color): Color {
  return c === "w" ? "b" : "w";
}

function sqFile(sq: Square): number {
  return sq.charCodeAt(0) - 97;
}

function sqRank(sq: Square): number {
  return parseInt(sq[1], 10) - 1; // 0..7
}

function makeSq(fileIdx: number, rankIdx: number): Square {
  return `${FILES[fileIdx]}${rankIdx + 1}` as Square;
}

function zoneName(sq: Square): string {
  const f = sqFile(sq);
  const r = sqRank(sq);
  if (CENTER_SQUARES.has(sq)) return "the center (d4–e5)";
  if (EXTENDED_CENTER.has(sq)) {
    if (f === 2) return "the central-queenside (c–d files)";
    if (f === 5) return "the central-kingside (e–f files)";
    return "the center (d–e files)";
  }
  if (f <= 2) return "the queenside (a–c files)";
  if (f >= 5) return "the kingside (f–h files)";
  if (r >= 2 && r <= 5) return "the center (d–e files)";
  return "the central files (d–e)";
}

function setFenTurn(fen: string, turn: Color): string {
  const parts = fen.split(" ");
  parts[1] = turn;
  parts[3] = "-"; // clear en-passant when flipping turn for static mobility probe
  return parts.join(" ");
}

function pieceMobility(fen: string, color: Color): Map<Square, Set<Square>> {
  const mob = new Map<Square, Set<Square>>();
  try {
    const probe = new Chess(setFenTurn(fen, color));
    for (const sq of ALL_SQUARES) {
      const p = probe.get(sq);
      if (p && p.color === color) mob.set(sq, new Set());
    }
    for (const m of probe.moves({ verbose: true })) {
      mob.get(m.from)?.add(m.to);
    }
  } catch {
    // fallback if flipped-turn FEN is in check
    try {
      const base = new Chess(fen);
      if (base.turn() === color) {
        for (const sq of ALL_SQUARES) {
          const p = base.get(sq);
          if (p && p.color === color) mob.set(sq, new Set());
        }
        for (const m of base.moves({ verbose: true })) {
          mob.get(m.from)?.add(m.to);
        }
      }
    } catch {
      // ignore
    }
  }
  return mob;
}

function isVulnerable(board: Chess, sq: Square): { vulnerable: boolean; attackers: Square[]; defenders: Square[] } {
  const p = board.get(sq);
  if (!p || p.type === "k") return { vulnerable: false, attackers: [], defenders: [] };
  const attackers = board.attackers(sq, opposite(p.color));
  if (attackers.length === 0) return { vulnerable: false, attackers: [], defenders: [] };
  const defenders = board.attackers(sq, p.color);
  if (defenders.length === 0) return { vulnerable: true, attackers, defenders };

  let minAtk = 99;
  for (const a of attackers) {
    const ap = board.get(a);
    if (ap) minAtk = Math.min(minAtk, PIECE_VALUES[ap.type]);
  }
  if (minAtk < PIECE_VALUES[p.type] || attackers.length > defenders.length) {
    return { vulnerable: true, attackers, defenders };
  }
  return { vulnerable: false, attackers, defenders };
}

function isOutpostSquare(board: Chess, sq: Square, color: Color): boolean {
  const rank = sqRank(sq);
  const file = sqFile(sq);
  if (color === "w" && (rank < 3 || rank > 5)) return false;
  if (color === "b" && (rank < 2 || rank > 4)) return false;

  // Supported by friendly pawn?
  const pawnRank = color === "w" ? rank - 1 : rank + 1;
  let supported = false;
  for (const df of [-1, 1]) {
    const nf = file + df;
    if (nf >= 0 && nf <= 7 && pawnRank >= 0 && pawnRank <= 7) {
      const p = board.get(makeSq(nf, pawnRank));
      if (p && p.color === color && p.type === "p") {
        supported = true;
        break;
      }
    }
  }
  if (!supported) return false;

  // Cannot be attacked by enemy pawn on adjacent files?
  const enemy = opposite(color);
  for (const df of [-1, 1]) {
    const nf = file + df;
    if (nf < 0 || nf > 7) continue;
    const startR = color === "w" ? rank + 1 : 1;
    const endR = color === "w" ? 6 : rank - 1;
    for (let nr = startR; nr <= endR; nr++) {
      const p = board.get(makeSq(nf, nr));
      if (p && p.color === enemy && p.type === "p") return false;
    }
  }
  return true;
}

function materialBalance(board: Chess): number {
  let total = 0;
  for (const sq of ALL_SQUARES) {
    const p = board.get(sq);
    if (p) total += p.color === "w" ? PIECE_VALUES[p.type] : -PIECE_VALUES[p.type];
  }
  return total;
}

function developedMinors(board: Chess, color: Color): number {
  const home = color === "w" ? 0 : 7;
  let count = 0;
  for (const sq of ALL_SQUARES) {
    const p = board.get(sq);
    if (p && p.color === color && (p.type === "n" || p.type === "b") && sqRank(sq) !== home) {
      count++;
    }
  }
  return count;
}

function countNonPawnPieces(board: Chess): number {
  let c = 0;
  for (const sq of ALL_SQUARES) {
    const p = board.get(sq);
    if (p && p.type !== "p" && p.type !== "k") c++;
  }
  return c;
}

function findKingSquare(board: Chess, color: Color): Square | null {
  for (const sq of ALL_SQUARES) {
    const p = board.get(sq);
    if (p && p.color === color && p.type === "k") return sq;
  }
  return null;
}

function describeStanding(cpWhite: number | null, mateWhite: number | null): string {
  if (mateWhite !== null) {
    const side = mateWhite > 0 ? "White" : "Black";
    return `${side} has forced mate in ${Math.abs(mateWhite)}`;
  }
  if (cpWhite === null) return "Evaluating position…";
  if (Math.abs(cpWhite) < 35) return "The position is roughly equal";
  const side = cpWhite > 0 ? "White" : "Black";
  const mag = Math.abs(cpWhite);
  if (mag < 100) return `${side} holds a slight edge (${formatEvalWhite(cpWhite)})`;
  if (mag < 200) return `${side} has a clear advantage (${formatEvalWhite(cpWhite)})`;
  if (mag < 350) return `${side} is winning (${formatEvalWhite(cpWhite)})`;
  return `${side} has a decisive winning advantage (${formatEvalWhite(cpWhite)})`;
}

export function classifyMove(
  playedUci: string,
  prevBestUci: string | null,
  prevMoverCp: number | null,
  afterMoverCp: number | null,
  secondBestMoverCp: number | null = null
): MoveClassification {
  const isBest = Boolean(prevBestUci && playedUci.slice(0, 4) === prevBestUci.slice(0, 4));
  if (prevMoverCp === null || afterMoverCp === null) {
    const label: MoveLabel = isBest ? "best" : "good";
    return { label, tone: CLASSIFICATION_TONES[label], cp_loss: 0, win_drop: 0 };
  }

  const cpLoss = isBest ? 0 : Math.max(0, Math.round(prevMoverCp - afterMoverCp));
  const winDrop = isBest ? 0 : Math.max(0, expectedWinrate(prevMoverCp) - expectedWinrate(afterMoverCp));
  const gapToSecond = secondBestMoverCp !== null ? prevMoverCp - secondBestMoverCp : 0;

  let label: MoveLabel;
  if (isBest && gapToSecond >= 180 && prevMoverCp >= -50) label = "brilliant";
  else if (isBest || (cpLoss <= 15 && winDrop < 2.0)) label = "best";
  else if (cpLoss <= 45 && winDrop < 4.5) label = "great";
  else if (cpLoss <= 90 && winDrop < 8.5) label = "good";
  else if (cpLoss <= 170 && winDrop < 14.0) label = "inaccuracy";
  else if (cpLoss <= 260 && winDrop < 21.0) label = "mistake";
  else label = "blunder";

  return {
    label,
    tone: CLASSIFICATION_TONES[label],
    cp_loss: cpLoss,
    win_drop: Math.round(winDrop * 10) / 10,
  };
}

function tryPlayUci(board: Chess, uci: string): Move | null {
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

export function uciToSan(fen: string, uci: string): string {
  try {
    const b = new Chess(fen);
    const mv = tryPlayUci(b, uci);
    return mv?.san ?? uci;
  } catch {
    return uci;
  }
}

export function analyzeGameState(params: {
  fen: string;
  prevFen?: string | null;
  lastMoveUci?: string | null;
  prevEvalCpWhite?: number | null;
  currEvalCpWhite?: number | null;
  currMateWhite?: number | null;
  prevBestUci?: string | null;
  secondBestMoverCp?: number | null;
}): GameStateAnalysis {
  const {
    fen,
    prevFen = null,
    lastMoveUci = null,
    prevEvalCpWhite = null,
    currEvalCpWhite = null,
    currMateWhite = null,
    prevBestUci = null,
    secondBestMoverCp = null,
  } = params;

  const board = new Chess(fen);
  const bullets: string[] = [];
  const tags: string[] = [];
  let classification: MoveClassification | null = null;
  let lastMoveSan: string | null = null;
  let moverColor: Color | null = null;

  if (prevFen && lastMoveUci) {
    try {
      const prevBoard = new Chess(prevFen);
      const mover = prevBoard.turn();
      const opp = opposite(mover);
      const prevCastling = prevBoard.getCastlingRights(mover);
      const mobBefore = pieceMobility(prevFen, mover);
      const moved = tryPlayUci(prevBoard, lastMoveUci);

      if (moved) {
        moverColor = mover;
        const moverStr = colorName(mover);
        const oppStr = colorName(opp);
        lastMoveSan = moved.san;

        const prevMoverCp = prevEvalCpWhite !== null ? (mover === "w" ? prevEvalCpWhite : -prevEvalCpWhite) : null;
        const afterMoverCp = currEvalCpWhite !== null ? (mover === "w" ? currEvalCpWhite : -currEvalCpWhite) : null;
        classification = classifyMove(lastMoveUci, prevBestUci, prevMoverCp, afterMoverCp, secondBestMoverCp);

        const wasCastling = moved.isKingsideCastle() || moved.isQueensideCastle();
        const nowCastling = board.getCastlingRights(mover);

        // 1. Castling rights check
        if (wasCastling) {
          tags.push("Castled");
          bullets.push(
            `${moverStr} castled ${moved.isKingsideCastle() ? "kingside" : "queenside"}, securing the king and activating the rook.`
          );
        } else if ((prevCastling.k && !nowCastling.k) || (prevCastling.q && !nowCastling.q)) {
          tags.push("Lost castling");
          if (prevCastling.k && prevCastling.q && !nowCastling.k && !nowCastling.q) {
            bullets.push(`Forfeited all castling rights by moving the king off ${moved.from}.`);
          } else if (prevCastling.k && !nowCastling.k) {
            bullets.push("Forfeited kingside castling rights.");
          } else {
            bullets.push("Forfeited queenside castling rights.");
          }
        }

        // 2. King exposure in opening/middlegame
        if (moved.piece === "k" && !wasCastling && countNonPawnPieces(board) >= 6) {
          const backRank = mover === "w" ? 0 : 7;
          const r = sqRank(moved.to);
          const f = sqFile(moved.to);
          if (r !== backRank && f >= 2 && f <= 5) {
            tags.push("Exposed king");
            bullets.push(
              `Moves the ${moverStr.toLowerCase()} king onto ${moved.to}, an exposed central square vulnerable to checks and attacks while queens are still on the board.`
            );
          }
        }

        // 3. Self-blocking / piece obstruction (e.g., 2...Ke7 blocking Qd8 & Bf8, or trapping a home-rank bishop)
        const mobAfter = pieceMobility(fen, mover);
        const blocked: string[] = [];
        const freed: string[] = [];
        const checkBlocking =
          moved.piece === "k" ||
          ["inaccuracy", "mistake", "blunder"].includes(classification.label);
        for (const sq of ALL_SQUARES) {
          if (sq === moved.from || sq === moved.to) continue;
          const p = board.get(sq);
          if (!p || p.color !== mover || p.type === "p" || p.type === "k") continue;
          const beforeCnt = mobBefore.get(sq)?.size ?? 0;
          const afterCnt = mobAfter.get(sq)?.size ?? 0;
          if (
            (checkBlocking && beforeCnt - afterCnt >= 2) ||
            (p.type === "b" && beforeCnt >= 2 && afterCnt === 0)
          ) {
            blocked.push(`${PIECE_NAMES[p.type]} on ${sq}`);
          } else if (afterCnt - beforeCnt >= 3) {
            freed.push(`${PIECE_NAMES[p.type]} on ${sq}`);
          }
        }
        if (blocked.length > 0) {
          tags.push("Blocks own pieces");
          const joined =
            blocked.length <= 2
              ? blocked.join(" and ")
              : `${blocked.slice(0, -1).join(", ")}, and ${blocked[blocked.length - 1]}`;
          bullets.push(`Directly blocks ${moverStr}'s own ${joined}, cutting off their development lanes.`);
        }

        // 4. Hanging / undefended pieces left vulnerable
        const hanging: string[] = [];
        for (const sq of ALL_SQUARES) {
          const p = board.get(sq);
          if (p && p.color === mover && p.type !== "k") {
            const v = isVulnerable(board, sq);
            if (v.vulnerable) {
              hanging.push(
                `${v.defenders.length === 0 ? "undefended" : "under-defended"} ${PIECE_NAMES[p.type]} on ${sq}`
              );
            }
          }
        }
        if (hanging.length > 0) {
          tags.push("Hanging target");
          bullets.push(
            `Leaves ${moverStr}'s ${hanging.slice(0, 2).join(" and ")} vulnerable to immediate capture by ${oppStr}.`
          );
        }

        // 5. Purpose & compensation audit
        const prevOriginal = new Chess(prevFen);
        const threats: string[] = [];
        for (const sq of ALL_SQUARES) {
          const p = board.get(sq);
          if (!p || p.color !== opp || p.type === "k") continue;
          if (board.isAttacked(sq, mover) && !prevOriginal.isAttacked(sq, mover)) {
            const v = isVulnerable(board, sq);
            if (v.vulnerable || PIECE_VALUES[p.type] >= 3) {
              threats.push(`${PIECE_NAMES[p.type]} on ${sq}`);
            }
          }
        }

        const developedMinor =
          (moved.piece === "n" || moved.piece === "b") &&
          sqRank(moved.from) === (mover === "w" ? 0 : 7) &&
          sqRank(moved.to) !== sqRank(moved.from);
        const claimedCenter = CENTER_SQUARES.has(moved.to) && moved.piece !== "k";
        const gaveCheck = board.isCheck();
        const hasPurpose = Boolean(
          moved.captured ||
            wasCastling ||
            developedMinor ||
            claimedCenter ||
            threats.length > 0 ||
            freed.length > 0 ||
            gaveCheck
        );

        if ((classification.label === "blunder" || classification.label === "mistake") && !hasPurpose) {
          tags.push("No compensation");
          bullets.push(
            `Serves no offensive or defensive purpose — a net-negative move handing ${oppStr} a ${formatEvalWhite(currEvalCpWhite, currMateWhite)} position on the spot.`
          );
        } else if (["brilliant", "great", "best", "good", "inaccuracy"].includes(classification.label)) {
          if (moved.captured) {
            bullets.push(`Captures ${oppStr}'s ${PIECE_NAMES[moved.captured]} on ${moved.to}.`);
          }
          if (developedMinor) {
            bullets.push(`Develops the ${PIECE_NAMES[moved.piece]} toward ${zoneName(moved.to)}.`);
          } else if (claimedCenter && moved.piece === "p") {
            bullets.push(`Stakes a direct claim in ${zoneName(moved.to)}.`);
          }
          if (freed.length > 0 && blocked.length === 0) {
            bullets.push(`Opens lanes for ${moverStr}'s ${freed.slice(0, 2).join(" and ")}.`);
          }
          if (threats.length > 0) {
            bullets.push(`Applies immediate pressure to ${oppStr}'s ${threats.slice(0, 2).join(" and ")}.`);
          }
          if (gaveCheck) {
            bullets.push(`Delivers check, forcing ${oppStr} to respond immediately.`);
          }
        }

        if (prevEvalCpWhite !== null && currEvalCpWhite !== null && classification.cp_loss >= 100) {
          bullets.push(
            `Eval shifted from ${formatEvalWhite(prevEvalCpWhite)} to ${formatEvalWhite(currEvalCpWhite)} (costing ${(classification.cp_loss / 100).toFixed(2)} pawns / ${Math.round(classification.win_drop)}% win chance).`
          );
        }
      }
    } catch {
      // ignore invalid prevFen
    }
  }

  let headline: string;
  if (board.isCheckmate()) {
    headline = `Checkmate — ${colorName(opposite(board.turn()))} wins!`;
  } else if (board.isStalemate()) {
    headline = "Stalemate — the game is a draw.";
  } else if (board.isCheck()) {
    headline = `${colorName(board.turn())} is in check. ${describeStanding(currEvalCpWhite, currMateWhite)}.`;
  } else if (lastMoveSan && classification && moverColor) {
    const moverStr = colorName(moverColor);
    const verdictMap: Record<MoveLabel, string> = {
      brilliant: `${moverStr}'s ${lastMoveSan} is brilliant!`,
      great: `${moverStr}'s ${lastMoveSan} is a strong move.`,
      best: `${moverStr}'s ${lastMoveSan} is the top engine choice.`,
      good: `${moverStr}'s ${lastMoveSan} is solid.`,
      inaccuracy: `${moverStr}'s ${lastMoveSan} is an inaccuracy.`,
      mistake: `${moverStr}'s ${lastMoveSan} is a mistake.`,
      blunder: `${moverStr}'s ${lastMoveSan} is a major blunder!`,
    };
    headline = `${verdictMap[classification.label]} ${describeStanding(currEvalCpWhite, currMateWhite)}.`;
  } else {
    headline = `${colorName(board.turn())} to move. ${describeStanding(currEvalCpWhite, currMateWhite)}.`;
  }

  const mat = materialBalance(board);
  if (mat !== 0) {
    const ahead = mat > 0 ? "White" : "Black";
    bullets.push(`Material: ${ahead} leads by +${Math.abs(mat)} pawn-unit${Math.abs(mat) !== 1 ? "s" : ""}.`);
  }

  // Always flag an exposed uncastled king on an active board (even on subsequent moves like 3. d4!)
  if (!tags.includes("Exposed king") && countNonPawnPieces(board) >= 6) {
    for (const c of ["w", "b"] as const) {
      const ksq = findKingSquare(board, c);
      if (!ksq) continue;
      const back = c === "w" ? 0 : 7;
      const r = sqRank(ksq);
      const f = sqFile(ksq);
      if (r !== back && f >= 2 && f <= 5) {
        const cr = board.getCastlingRights(c);
        const lost = !cr.k && !cr.q;
        bullets.push(
          `${colorName(c)}'s king remains exposed on ${ksq}${lost ? " with castling rights already forfeited." : "."}`
        );
      }
    }
  }

  const wDev = developedMinors(board, "w");
  const bDev = developedMinors(board, "b");
  if (Math.abs(wDev - bDev) >= 2) {
    const leader = wDev > bDev ? "White" : "Black";
    bullets.push(`Development lead: ${leader} has ${Math.max(wDev, bDev)} minor pieces out vs ${Math.min(wDev, bDev)}.`);
  }

  if (bullets.length === 0) {
    const wCenter = [...CENTER_SQUARES].filter((sq) => board.isAttacked(sq, "w")).length;
    const bCenter = [...CENTER_SQUARES].filter((sq) => board.isAttacked(sq, "b")).length;
    bullets.push(
      `Balanced tension — White controls ${wCenter}/4 central squares, Black controls ${bCenter}/4.`
    );
  }

  return {
    headline,
    standing: describeStanding(currEvalCpWhite, currMateWhite),
    last_move_san: lastMoveSan,
    classification,
    eval_before: prevEvalCpWhite !== null ? formatEvalWhite(prevEvalCpWhite) : null,
    eval_after: formatEvalWhite(currEvalCpWhite, currMateWhite),
    tags: tags.slice(0, 5),
    bullets: bullets.slice(0, 5),
  };
}

export function analyzeCandidateMove(
  fen: string,
  moveUci: string,
  pvUcis?: string[],
  cpMover: number | null = null,
  mateMover: number | null = null,
  threat: ThreatInfo | null = null
): CandidateAnalysis {
  const board = new Chess(fen);
  const mover = board.turn();
  const opp = opposite(mover);
  const moverStr = colorName(mover);
  const oppStr = colorName(opp);

  const mobBeforeOwn = pieceMobility(fen, mover);
  const mobBeforeOpp = pieceMobility(fen, opp);
  const ownVulnBefore = new Set<Square>();
  const oppAttackedBefore = new Set<Square>();

  for (const sq of ALL_SQUARES) {
    const p = board.get(sq);
    if (!p) continue;
    if (p.color === mover && isVulnerable(board, sq).vulnerable) ownVulnBefore.add(sq);
    if (p.color === opp && board.isAttacked(sq, mover)) oppAttackedBefore.add(sq);
  }
  const centerBefore = [...CENTER_SQUARES].filter((sq) => board.isAttacked(sq, mover)).length;

  const after = new Chess(fen);
  const moved = tryPlayUci(after, moveUci);
  if (!moved) {
    return {
      uci: moveUci,
      san: moveUci,
      eval_display: "—",
      cp_mover: cpMover,
      mate_mover: mateMover,
      goal_tags: [],
      headline: `Play ${moveUci}.`,
      rationale: "",
      follow_up_san: [moveUci],
      follow_up_note: "",
      pv_steps: [],
      line_payoff: "",
    };
  }

  const afterFen = after.fen();
  const mobAfterOwn = pieceMobility(afterFen, mover);
  const mobAfterOpp = pieceMobility(afterFen, opp);
  const centerAfter = [...CENTER_SQUARES].filter((sq) => after.isAttacked(sq, mover)).length;

  const goalTags: string[] = [];
  const reasons: string[] = [];

  const disc = detectDiscoveredOrDoubleCheck(after, moved);
  const fork = detectFork(after, moved);
  const pin = detectPin(after, moved);
  const stopsThreat = moveNeutralizesThreat(fen, moveUci, threat);

  if (after.isCheckmate()) {
    goalTags.push("Checkmate");
    reasons.push(`${moved.san} delivers immediate checkmate!`);
  } else if (disc === "double") {
    goalTags.push("Double check");
    reasons.push(`Delivers double check, forcing ${oppStr}'s king to move immediately.`);
  } else if (disc === "discovered") {
    goalTags.push("Discovered check");
    reasons.push(`Unleashes a discovered check, winning a decisive tempo.`);
  } else if (after.isCheck()) {
    goalTags.push("Forcing check");
    reasons.push(`Gives check on ${moved.to}, seizing the initiative and forcing ${oppStr} to respond.`);
  }

  if (fork) {
    goalTags.push("Fork");
    reasons.push(`Forks ${oppStr}'s ${fork.join(" and ")} simultaneously.`);
  }

  if (stopsThreat && threat) {
    goalTags.push("Stops threat");
    reasons.push(`Neutralizes ${oppStr}'s threat of ${threat.san}.`);
  }

  if (moved.captured) {
    const targetName = `${PIECE_NAMES[moved.captured]} on ${moved.to}`;
    const wasUndefended = board.attackers(moved.to, opp).length === 0;
    if (wasUndefended) {
      goalTags.push("Win material");
      reasons.push(`Immediately wins the undefended ${oppStr.toLowerCase()} ${targetName}.`);
    } else if (CENTER_SQUARES.has(moved.to) && moved.piece === "p" && moved.captured === "p") {
      goalTags.push("Break center");
      reasons.push(`Liquidates the central tension by removing ${oppStr}'s ${targetName} and breaking up their center.`);
    } else if (PIECE_VALUES[moved.captured] > PIECE_VALUES[moved.piece]) {
      goalTags.push("Win material");
      reasons.push(`Wins material by capturing ${oppStr}'s higher-value ${targetName}.`);
    } else {
      goalTags.push("Capture / Trade");
      reasons.push(`Captures ${oppStr}'s ${targetName} to simplify or gain concrete activity.`);
    }
  }

  if (pin) {
    goalTags.push("Pin");
    reasons.push(`Pins ${oppStr}'s ${pin.victim} against the ${pin.anchor}.`);
  }

  if (moved.isKingsideCastle() || moved.isQueensideCastle()) {
    goalTags.push("King safety");
    reasons.push(
      `Castles ${moved.isKingsideCastle() ? "kingside" : "queenside"}, securing the king and activating the rook.`
    );
  }

  if ((moved.piece === "n" || moved.piece === "b") && isOutpostSquare(after, moved.to, mover)) {
    goalTags.push("Create outpost");
    reasons.push(
      `Plants the ${PIECE_NAMES[moved.piece]} on an outpost at ${moved.to} where ${oppStr}'s pawns cannot drive it away.`
    );
  }

  // Protect / rescue friendly piece
  const rescued = ownVulnBefore.has(moved.from) && !isVulnerable(after, moved.to).vulnerable;
  const defendedOthers: string[] = [];
  for (const sq of ownVulnBefore) {
    if (sq === moved.from) continue;
    const p = after.get(sq);
    if (p && p.color === mover && !isVulnerable(after, sq).vulnerable) {
      defendedOthers.push(`${PIECE_NAMES[p.type]} on ${sq}`);
    }
  }
  if (rescued || defendedOthers.length > 0) {
    goalTags.push("Protect piece");
    if (rescued) {
      reasons.push(`Rescues the threatened ${PIECE_NAMES[moved.piece]} from ${moved.from} to safety on ${moved.to}.`);
    }
    if (defendedOthers.length > 0) {
      reasons.push(`Defends ${moverStr}'s threatened ${defendedOthers.slice(0, 2).join(" and ")}.`);
    }
  }

  // Attack / intimidate enemy pieces
  const newlyAttacked: string[] = [];
  for (const sq of ALL_SQUARES) {
    const p = after.get(sq);
    if (!p || p.color !== opp || p.type === "k") continue;
    if (after.isAttacked(sq, mover) && !oppAttackedBefore.has(sq)) {
      const v = isVulnerable(after, sq);
      if (v.vulnerable || PIECE_VALUES[p.type] >= 3) {
        newlyAttacked.push(`${PIECE_NAMES[p.type]} on ${sq}`);
      }
    }
  }
  if (newlyAttacked.length > 0) {
    goalTags.push("Attack / Pressure");
    reasons.push(`Directly attacks and pressures ${oppStr}'s ${newlyAttacked.slice(0, 2).join(" and ")}.`);
  }

  // Box in enemy pieces
  const boxedIn: string[] = [];
  for (const sq of ALL_SQUARES) {
    const p = after.get(sq);
    if (!p || p.color !== opp || p.type === "p" || p.type === "k") continue;
    const bCnt = mobBeforeOpp.get(sq)?.size ?? 0;
    const aCnt = mobAfterOpp.get(sq)?.size ?? 0;
    if (bCnt >= 3 && bCnt - aCnt >= 3) {
      boxedIn.push(`${PIECE_NAMES[p.type]} on ${sq}`);
    }
  }
  if (boxedIn.length > 0) {
    goalTags.push("Box in piece");
    reasons.push(`Restricts and boxes in ${oppStr}'s ${boxedIn.slice(0, 2).join(" and ")}.`);
  }

  // Free own lanes
  const freed: string[] = [];
  for (const sq of ALL_SQUARES) {
    if (sq === moved.from || sq === moved.to) continue;
    const p = after.get(sq);
    if (!p || p.color !== mover || p.type === "p" || p.type === "k") continue;
    const bCnt = mobBeforeOwn.get(sq)?.size ?? 0;
    const aCnt = mobAfterOwn.get(sq)?.size ?? 0;
    if (aCnt - bCnt >= 3) {
      freed.push(`${PIECE_NAMES[p.type]} on ${sq}`);
    }
  }
  if (freed.length > 0) {
    goalTags.push("Free a lane");
    reasons.push(`Opens lanes and frees up ${moverStr}'s ${freed.slice(0, 2).join(" and ")}.`);
  }

  // Space / clamp / develop / open file
  if (moved.piece === "p" && !moved.captured) {
    const z = zoneName(moved.to);
    const aheadRank = sqRank(moved.to) + (mover === "w" ? 1 : -1);
    let locks = false;
    if (aheadRank >= 0 && aheadRank <= 7) {
      const ap = after.get(makeSq(sqFile(moved.to), aheadRank));
      if (ap && ap.color === opp && ap.type === "p") locks = true;
    }
    if (locks) {
      goalTags.push("Clamp / Close");
      reasons.push(`Gains space in ${z} while clamping the pawn structure and keeping enemy lanes closed.`);
    } else {
      goalTags.push("Gain space");
      if (centerAfter > centerBefore) {
        reasons.push(`Claims space in ${z} and increases control over the central squares.`);
      } else {
        reasons.push(`Gains space in ${z} to support piece activity.`);
      }
    }
  } else if (moved.piece === "n" || moved.piece === "b") {
    const home = mover === "w" ? 0 : 7;
    if (sqRank(moved.from) === home) {
      goalTags.push("Develop piece");
      reasons.push(`Develops the ${PIECE_NAMES[moved.piece]} to ${moved.to}, contesting ${zoneName(moved.to)}.`);
    }
  } else if (moved.piece === "r") {
    const f = sqFile(moved.to);
    let ownPawnOnFile = false;
    for (let r = 0; r < 8; r++) {
      const p = after.get(makeSq(f, r));
      if (p && p.color === mover && p.type === "p") ownPawnOnFile = true;
    }
    if (!ownPawnOnFile) {
      goalTags.push("Seize open file");
      reasons.push(`Places the rook on the open/semi-open ${FILES[f]}-file to pressure ${oppStr}'s camp.`);
    }
  }

  // Full causal PV deconstruction (move-by-move annotations + end-of-line payoff!)
  const { steps: pvSteps, payoff: linePayoff } = deconstructPvLine(
    fen,
    pvUcis && pvUcis.length > 0 ? pvUcis : [moveUci]
  );
  const followUpSan = pvSteps.map((s) => s.san);
  let followUpNote = "";
  if (followUpSan.length >= 3) {
    const oppReply = followUpSan[1];
    const ourNext = followUpSan[2];
    if (goalTags.length === 0 || (goalTags.length < 3 && !moved.captured && !after.isCheck())) {
      goalTags.push("Prep move");
    }
    followUpNote = `Sets up ${ourNext} after ${oppStr}'s best reply ${oppReply} (${followUpSan.slice(0, 5).join(" ")}).`;
  }

  if (goalTags.length === 0) goalTags.push("Improve position");
  if (reasons.length === 0) {
    reasons.push(
      `Repositions the ${PIECE_NAMES[moved.piece]} to ${moved.to} to improve coordination in ${zoneName(moved.to)}.`
    );
  }

  const cpWhite = cpMover !== null ? (mover === "w" ? cpMover : -cpMover) : null;
  const mateWhite = mateMover !== null ? (mover === "w" ? mateMover : -mateMover) : null;

  return {
    uci: moveUci,
    san: moved.san,
    eval_display: formatEvalWhite(cpWhite, mateWhite),
    cp_mover: cpMover,
    mate_mover: mateMover,
    goal_tags: goalTags.slice(0, 4),
    headline: reasons[0],
    rationale: reasons.slice(0, 3).join(" "),
    follow_up_san: followUpSan,
    follow_up_note: followUpNote,
    pv_steps: pvSteps,
    line_payoff: linePayoff,
    stops_threat: stopsThreat,
  };
}

function lowerFirst(s: string): string {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

export function compareCandidates(
  candidates: CandidateAnalysis[],
  queenParsed?: QueenParsedAnalysis | null
): MoveComparison[] {
  if (candidates.length < 2) return [];
  const best = candidates[0];
  const bestTags = new Set(best.goal_tags);
  const bestStrength = best.headline.replace(/\.$/, "");

  return candidates.slice(1, 3).map((alt) => {
    const altTags = new Set(alt.goal_tags);
    const uniqueBest = best.goal_tags.filter((t) => !altTags.has(t));
    const uniqueAlt = alt.goal_tags.filter((t) => !bestTags.has(t));
    const altTrait = alt.headline.replace(/\.$/, "");

    let diffPawns: number | null = null;
    let diffLabel = "";
    if (best.cp_mover !== null && alt.cp_mover !== null) {
      const diffCp = best.cp_mover - alt.cp_mover;
      diffPawns = Math.round(diffCp) / 100;
      if (diffCp <= 15) diffLabel = "virtually equal";
      else if (diffCp <= 50) diffLabel = `${diffPawns.toFixed(2)} pawns slightly worse`;
      else if (diffCp <= 130) diffLabel = `${diffPawns.toFixed(2)} pawns worse`;
      else diffLabel = `${diffPawns.toFixed(2)} pawns much worse`;
    }

    // Concrete Move-B Refutation (opponent's exact best reply from Stockfish PV!)
    let refutation: RefutationInfo | null = null;
    if (alt.pv_steps && alt.pv_steps.length >= 2) {
      const oppReply = alt.pv_steps[1];
      refutation = {
        reply_uci: oppReply.uci,
        reply_san: oppReply.san,
        reply_reason: oppReply.annotation,
        steps: alt.pv_steps.slice(0, 4),
      };
    }

    let summary: string;
    if (diffPawns !== null && diffPawns <= 0.15) {
      summary = `${alt.san} (${alt.eval_display}) is virtually equal to ${best.san} (${best.eval_display}). ${alt.headline} Pick ${best.san} if you prefer ${uniqueBest.slice(0, 2).join(" & ").toLowerCase() || "cleaner activity"}.`;
    } else if (refutation && diffPawns !== null && diffPawns >= 0.4) {
      summary = `After ${alt.san} (${alt.eval_display}), opponent replies ${refutation.reply_san} (${lowerFirst(refutation.reply_reason.replace(/\.$/, ""))}). ${best.san} (${best.eval_display}) is stronger because it ${lowerFirst(bestStrength)}.`;
    } else if (bestTags.has("Win material") && !altTags.has("Win material")) {
      summary = `${alt.san} (${alt.eval_display}) is playable (${lowerFirst(altTrait)}), but ${best.san} (${best.eval_display}) is clearly better because it ${lowerFirst(bestStrength)}.`;
    } else if (bestTags.has("Break center") && !altTags.has("Break center")) {
      summary = `${alt.san} (${alt.eval_display}) is more passive (${lowerFirst(altTrait)}), whereas ${best.san} (${best.eval_display}) directly challenges the center (${lowerFirst(bestStrength)}).`;
    } else if (bestTags.has("Forcing check") && !altTags.has("Forcing check")) {
      summary = `${alt.san} (${alt.eval_display}) lets the opponent consolidate, while ${best.san} (${best.eval_display}) keeps the initiative with check.`;
    } else {
      const extra = uniqueAlt.length > 0 ? ` (${uniqueAlt.slice(0, 2).join(", ").toLowerCase()})` : "";
      summary = `${alt.san} (${alt.eval_display}) ${lowerFirst(altTrait)}${extra}, but ${best.san} (${best.eval_display}) is stronger by ${diffLabel || "a clear margin"}: ${lowerFirst(bestStrength)}.`;
    }

    return {
      best_san: best.san,
      best_eval: best.eval_display,
      alt_uci: alt.uci,
      alt_san: alt.san,
      alt_eval: alt.eval_display,
      diff_pawns: diffPawns,
      diff_label: diffLabel,
      alt_tags: alt.goal_tags,
      summary,
      refutation,
      queen_note: queenParsed?.move_mentions?.[alt.san] ?? null,
    };
  });
}

export function cleanVerboseQueenProse(text: string): string {
  const capRe =
    /\b(?:white|black)\s+(pawn|knight|bishop|rook|queen|king)\s+([a-h][1-8])\s+takes\s+(?:white|black)\s+(?:pawn|knight|bishop|rook|queen|king)\s+([a-h][1-8])\b/gi;
  const mvRe = /\b(?:white|black)\s+(pawn|knight|bishop|rook|queen|king)\s+([a-h][1-8])-([a-h][1-8])\b/gi;

  return text
    .replace(capRe, (_, piece: string, src: string, dst: string) => {
      const p = piece.toLowerCase();
      return p === "pawn" ? `${src[0]}x${dst}` : `${PIECE_LETTER[p] ?? ""}x${dst}`;
    })
    .replace(mvRe, (_, piece: string, src: string, dst: string) => {
      const p = piece.toLowerCase();
      if (p === "pawn") return dst;
      if (p === "king" && ((src === "e1" && dst === "g1") || (src === "e8" && dst === "g8"))) return "O-O";
      if (p === "king" && ((src === "e1" && dst === "c1") || (src === "e8" && dst === "c8"))) return "O-O-O";
      return `${PIECE_LETTER[p] ?? ""}${dst}`;
    })
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function splitChessSentences(text: string): string[] {
  if (!text) return [];
  // Protect move numbers (1.e4, 2...Ke7) and decimals (+3.30) from breaking sentences!
  const protectedText = text
    .replace(/(\b\d+)\.(\.\.)?(\s*[a-hKQRBNO])/g, "$1<DOT>$2$3")
    .replace(/(\d)\.(\d)/g, "$1<DOT>$2");
  return protectedText
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((s) => s.replace(/<DOT>/g, ".").trim())
    .filter(Boolean);
}

export function parseQueenOutput(
  explanation: string,
  fen: string,
  bestMoveUci?: string | null,
  criticalLine?: unknown
): QueenParsedAnalysis {
  const fieldRe =
    /^(ANALYSIS|BEST_MOVE|CRITICAL_LINE|PROMISING_MOVES|EVALUATION):\s*([\s\S]*?)(?=^(?:ANALYSIS|BEST_MOVE|CRITICAL_LINE|PROMISING_MOVES|EVALUATION):|$)/gm;
  const fields: Record<string, string> = {};
  let match: RegExpExecArray | null;
  while ((match = fieldRe.exec(explanation || "")) !== null) {
    fields[match[1]] = match[2].trim();
  }

  const analysisRaw = fields.ANALYSIS || (explanation || "").trim();
  const analysisClean = cleanVerboseQueenProse(analysisRaw);
  const sentences = splitChessSentences(analysisClean);

  const board = new Chess(fen);
  let bestSan: string | null = null;
  if (bestMoveUci) {
    const mv = tryPlayUci(new Chess(fen), bestMoveUci);
    if (mv) bestSan = mv.san;
  }

  const critUcis: string[] = [];
  if (criticalLine && typeof criticalLine === "object" && !Array.isArray(criticalLine)) {
    const steps = (criticalLine as { legal_steps?: Array<{ uci?: string }> }).legal_steps;
    if (Array.isArray(steps)) {
      for (const s of steps) if (s.uci) critUcis.push(s.uci);
    }
  } else if (Array.isArray(criticalLine)) {
    for (const item of criticalLine) {
      if (typeof item === "string" && item.length >= 4) critUcis.push(item);
      else if (item && typeof item === "object" && typeof (item as { uci?: string }).uci === "string") {
        critUcis.push((item as { uci: string }).uci);
      }
    }
  }

  const critSan: string[] = [];
  const sim = new Chess(fen);
  for (const u of critUcis.slice(0, 8)) {
    const mv = tryPlayUci(sim, u);
    if (!mv) break;
    critSan.push(mv.san);
  }

  const legalSans = board.moves();
  const moveMentions: Record<string, string> = {};
  for (const san of legalSans) {
    const base = san.replace(/[+#]$/, "");
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pat = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`);
    for (const s of sentences) {
      if (pat.test(s) && s.length >= 25 && !/^The (?:root )?position arises after/i.test(s)) {
        moveMentions[san] = s;
        break;
      }
    }
  }

  const keyInsights: string[] = [];
  for (const s of sentences) {
    if (/^The (?:root )?position (?:arises after|is a )/i.test(s)) continue;
    if (s.length < 20) continue;
    keyInsights.push(s);
    if (keyInsights.length >= 2) break;
  }
  if (keyInsights.length === 0 && sentences.length > 0) {
    keyInsights.push(...sentences.slice(0, 2));
  }

  return {
    best_move_uci: bestMoveUci ?? null,
    best_move_san: bestSan,
    critical_line_san: critSan,
    promising_raw: cleanVerboseQueenProse(fields.PROMISING_MOVES || ""),
    evaluation: cleanVerboseQueenProse(fields.EVALUATION || ""),
    analysis_clean: analysisClean,
    key_insights: keyInsights,
    move_mentions: moveMentions,
    truncated: Boolean(analysisClean && !/[.!?]$/.test(analysisClean) && !fields.BEST_MOVE),
  };
}

export function buildLocalCoachReport(params: {
  fen: string;
  pvs: PvLine[];
  prevFen?: string | null;
  lastMoveUci?: string | null;
  prevEvalCpWhite?: number | null;
  currEvalCpWhite?: number | null;
  currMateWhite?: number | null;
  prevBestUci?: string | null;
  secondBestMoverCp?: number | null;
  queenParsed?: QueenParsedAnalysis | null;
  nullMoveThreat?: NullMoveThreatResult | null;
}): CoachReport {
  const {
    fen,
    pvs,
    prevFen = null,
    lastMoveUci = null,
    prevEvalCpWhite = null,
    currEvalCpWhite = null,
    currMateWhite = null,
    prevBestUci = null,
    secondBestMoverCp = null,
    queenParsed = null,
    nullMoveThreat = null,
  } = params;

  const board = new Chess(fen);
  const currentMoverCp = pvs[0]?.cp ?? null;
  const threat = buildThreatInfo(fen, currentMoverCp, nullMoveThreat);

  const gameState = analyzeGameState({
    fen,
    prevFen,
    lastMoveUci,
    prevEvalCpWhite,
    currEvalCpWhite,
    currMateWhite,
    prevBestUci,
    secondBestMoverCp,
  });
  gameState.threat = threat;

  const candidates = pvs.slice(0, 3).map((pv) =>
    analyzeCandidateMove(fen, pv.move, pv.pv, pv.cp, pv.mate, threat)
  );

  if (candidates.length === 0 && queenParsed?.best_move_uci) {
    candidates.push(analyzeCandidateMove(fen, queenParsed.best_move_uci, undefined, null, null, threat));
  }

  const bestMove = candidates[0] ?? null;
  if (bestMove && queenParsed) {
    bestMove.queen_agrees = Boolean(queenParsed.best_move_san && queenParsed.best_move_san === bestMove.san);
    bestMove.queen_best_san = queenParsed.best_move_san;
    bestMove.queen_insight =
      queenParsed.move_mentions[bestMove.san] ?? queenParsed.key_insights[0] ?? null;
  }

  const comparisons = compareCandidates(candidates, queenParsed);

  let missedOpportunity: MissedOpportunity | null = null;
  if (
    prevFen &&
    lastMoveUci &&
    prevBestUci &&
    lastMoveUci.slice(0, 4) !== prevBestUci.slice(0, 4) &&
    gameState.classification &&
    ["inaccuracy", "mistake", "blunder"].includes(gameState.classification.label) &&
    gameState.last_move_san
  ) {
    try {
      const missedBest = analyzeCandidateMove(prevFen, prevBestUci);
      missedOpportunity = {
        played_san: gameState.last_move_san,
        best_san: missedBest.san,
        best_uci: prevBestUci,
        best_tags: missedBest.goal_tags,
        why_better: `Instead of ${gameState.last_move_san}, ${missedBest.san} was much stronger: ${missedBest.rationale}`,
      };
    } catch {
      // ignore
    }
  }

  return {
    fen,
    turn: colorName(board.turn()),
    game_state: gameState,
    best_move: bestMove,
    candidates,
    comparisons,
    missed_opportunity: missedOpportunity,
    queen_analysis: queenParsed,
    synthesizer: queenParsed ? "grounded-wrapper + queen-4b" : "instant-ground-truth",
  };
}
