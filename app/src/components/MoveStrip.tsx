import { CLASSIFICATION_GLYPHS } from "../lib/chessCoach";
import type { MoveLabel } from "../lib/types";

export interface MovePairRow {
  n: number;
  w?: { ply: number; san: string; label?: MoveLabel; tone?: string };
  b?: { ply: number; san: string; label?: MoveLabel; tone?: string };
}

export function MoveStrip({
  pairs,
  currentPly,
  onPrev,
  onNext,
  onJump,
  canPrev,
  canNext,
}: {
  pairs: MovePairRow[];
  currentPly: number;
  onPrev: () => void;
  onNext: () => void;
  onJump: (ply: number) => void;
  canPrev: boolean;
  canNext: boolean;
}) {
  const renderMove = (m?: { ply: number; san: string; label?: MoveLabel; tone?: string }) => {
    if (!m) return null;
    const isActive = m.ply === currentPly;
    const glyph = m.label ? CLASSIFICATION_GLYPHS[m.label] : "";
    return (
      <button
        key={m.ply}
        type="button"
        className={`move-chip ${isActive ? "active" : ""}`}
        onClick={() => onJump(m.ply)}
        title={`Jump to ply ${m.ply}${m.label ? ` (${m.label})` : ""}`}
      >
        <span>{m.san}</span>
        {glyph && (
          <span className="move-glyph" style={isActive ? undefined : { color: m.tone }}>
            {glyph}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="move-strip" role="navigation" aria-label="Move navigation">
      <button
        id="move-prev-btn"
        type="button"
        className="nav-btn"
        onClick={onPrev}
        disabled={!canPrev}
        title="Previous move"
      >
        ◀
      </button>
      <button
        id="move-next-btn"
        type="button"
        className="nav-btn"
        onClick={onNext}
        disabled={!canNext}
        title="Next move"
      >
        ▶
      </button>
      <div className="move-strip-scroll">
        {pairs.length === 0 ? (
          <span className="move-strip-empty">No moves yet — click a piece or try a demo below</span>
        ) : (
          pairs.map((p) => (
            <span key={p.n} className="move-pair">
              <span className="move-num">{p.n}.</span>
              {renderMove(p.w)}
              {renderMove(p.b)}
            </span>
          ))
        )}
      </div>
    </div>
  );
}
