import type { PieceSymbol, Color, Square } from "chess.js";
import type { PvLine } from "../lib/types";

export interface BoardCell {
  square: Square;
  type: PieceSymbol;
  color: Color;
}

const PIECE_ALT: Record<string, string> = {
  wp: "White pawn",
  wn: "White knight",
  wb: "White bishop",
  wr: "White rook",
  wq: "White queen",
  wk: "White king",
  bp: "Black pawn",
  bn: "Black knight",
  bb: "Black bishop",
  br: "Black rook",
  bq: "Black queen",
  bk: "Black king",
};

const ARROW_COLORS = ["#22c55e", "#eab308", "#94a3b8"];

function squareCenter(sq: string, orientation: "white" | "black"): { x: number; y: number } {
  const file = sq.charCodeAt(0) - 97;
  const rank = parseInt(sq[1], 10);
  if (orientation === "white") {
    return { x: (file + 0.5) * 100, y: (8 - rank + 0.5) * 100 };
  }
  return { x: (7 - file + 0.5) * 100, y: (rank - 0.5) * 100 };
}

export function ChessBoard({
  board,
  orientation,
  selected,
  legalTargets,
  lastMove,
  checkSquare,
  pvs,
  arrowsOn,
  hoverMoveUci,
  threatMoveUci,
  isPreviewing,
  onSquareClick,
}: {
  board: (BoardCell | null)[][];
  orientation: "white" | "black";
  selected: Square | null;
  legalTargets: Square[];
  lastMove: { from: Square; to: Square } | null;
  checkSquare: Square | null;
  pvs: PvLine[];
  arrowsOn: boolean;
  hoverMoveUci: string | null;
  threatMoveUci: string | null;
  isPreviewing: boolean;
  onSquareClick: (sq: Square) => void;
}) {
  const ranks = orientation === "white" ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const files = orientation === "white" ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const targetSet = new Set(legalTargets);

  return (
    <div className={`board-wrapper ${isPreviewing ? "board-previewing" : ""}`} id="chess-board">
      <div className="chess-grid">
        {ranks.map((rIdx, rowVisual) =>
          files.map((fIdx, colVisual) => {
            const sq = `${"abcdefgh"[fIdx]}${8 - rIdx}` as Square;
            const piece = board[rIdx]?.[fIdx] ?? null;
            const isLight = (rIdx + fIdx) % 2 === 0;
            const isSelected = !isPreviewing && selected === sq;
            const isLast = lastMove?.from === sq || lastMove?.to === sq;
            const isCheck = checkSquare === sq;
            const isTarget = !isPreviewing && targetSet.has(sq);

            const cls = [
              "square",
              isLight ? "light" : "dark",
              isLast ? "last-move" : "",
              isSelected ? "selected" : "",
              isCheck ? "in-check" : "",
            ]
              .filter(Boolean)
              .join(" ");

            const pieceCode = piece ? `${piece.color}${piece.type.toUpperCase()}` : null;

            return (
              <button
                key={sq}
                type="button"
                data-square={sq}
                className={cls}
                onClick={() => onSquareClick(sq)}
                aria-label={piece ? `${PIECE_ALT[`${piece.color}${piece.type}`]} on ${sq}` : sq}
              >
                {colVisual === 0 && <span className="coord-rank">{8 - rIdx}</span>}
                {rowVisual === 7 && <span className="coord-file">{"abcdefgh"[fIdx]}</span>}
                {isTarget && !piece && <span className="legal-dot" />}
                {isTarget && piece && <span className="legal-ring" />}
                {pieceCode && (
                  <img
                    className="piece-img"
                    src={`./pieces/alpha/${pieceCode}.svg`}
                    alt={PIECE_ALT[`${piece!.color}${piece!.type}`] ?? ""}
                    draggable={false}
                  />
                )}
              </button>
            );
          })
        )}
      </div>

      {!isPreviewing && (arrowsOn || hoverMoveUci || threatMoveUci) && (
        <div className="arrows-overlay">
          <svg viewBox="0 0 800 800" style={{ width: "100%", height: "100%" }}>
            <defs>
              {ARROW_COLORS.map((color, idx) => (
                <marker
                  key={idx}
                  id={`arrow-head-${idx}`}
                  markerWidth="42"
                  markerHeight="30"
                  refX="36"
                  refY="15"
                  orient="auto"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M2,2 L38,15 L2,28 Z" fill={color} opacity="0.65" />
                </marker>
              ))}
              <marker
                id="arrow-head-hover"
                markerWidth="44"
                markerHeight="32"
                refX="37"
                refY="16"
                orient="auto"
                markerUnits="userSpaceOnUse"
              >
                <path d="M2,2 L40,16 L2,30 Z" fill="#e6a83c" opacity="0.92" />
              </marker>
              <marker
                id="arrow-head-threat"
                markerWidth="44"
                markerHeight="32"
                refX="37"
                refY="16"
                orient="auto"
                markerUnits="userSpaceOnUse"
              >
                <path d="M2,2 L40,16 L2,30 Z" fill="#f87171" opacity="0.92" />
              </marker>
            </defs>

            {arrowsOn &&
              pvs.slice(0, 3).map((pv, idx) => {
                if (!pv.move || pv.move.length < 4) return null;
                const a = squareCenter(pv.move.slice(0, 2), orientation);
                const b = squareCenter(pv.move.slice(2, 4), orientation);
                return (
                  <line
                    key={`${pv.move}-${idx}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={ARROW_COLORS[idx]}
                    strokeWidth={[17, 12, 9][idx]}
                    strokeOpacity={hoverMoveUci || threatMoveUci ? 0.18 : 0.56 - idx * 0.08}
                    strokeLinecap="round"
                    markerEnd={`url(#arrow-head-${idx})`}
                  />
                );
              })}

            {threatMoveUci && threatMoveUci.length >= 4 && (() => {
              const a = squareCenter(threatMoveUci.slice(0, 2), orientation);
              const b = squareCenter(threatMoveUci.slice(2, 4), orientation);
              return (
                <line
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke="#f87171"
                  strokeWidth={18}
                  strokeDasharray="24 16"
                  strokeOpacity={0.92}
                  strokeLinecap="round"
                  markerEnd="url(#arrow-head-threat)"
                />
              );
            })()}

            {hoverMoveUci && hoverMoveUci.length >= 4 && (() => {
              const a = squareCenter(hoverMoveUci.slice(0, 2), orientation);
              const b = squareCenter(hoverMoveUci.slice(2, 4), orientation);
              return (
                <line
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke="#e6a83c"
                  strokeWidth={20}
                  strokeOpacity={0.88}
                  strokeLinecap="round"
                  markerEnd="url(#arrow-head-hover)"
                />
              );
            })()}
          </svg>
        </div>
      )}
    </div>
  );
}
