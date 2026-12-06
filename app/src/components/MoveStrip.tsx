import { useEffect, useRef } from "react";
import { CLASSIFICATION_GLYPHS } from "../lib/chessCoach";
import type { MoveLabel } from "../lib/types";

export interface MoveEntry {
  ply: number;
  san: string;
  label?: MoveLabel;
  tone?: string;
  hasQueen?: boolean;
}

export interface MovePairRow {
  n: number;
  w?: MoveEntry;
  b?: MoveEntry;
}

export function MoveStrip({
  pairs,
  currentPly,
  onFirst,
  onPrev,
  onNext,
  onLast,
  onJump,
  canPrev,
  canNext,
}: {
  pairs: MovePairRow[];
  currentPly: number;
  onFirst: () => void;
  onPrev: () => void;
  onNext: () => void;
  onLast: () => void;
  onJump: (ply: number) => void;
  canPrev: boolean;
  canNext: boolean;
}) {
  const activeChipRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeChipRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
      inline: "center",
    });
  }, [currentPly, pairs.length]);

  const renderMove = (m?: MoveEntry) => {
    if (!m) return null;
    const isActive = m.ply === currentPly;
    const glyph = m.label ? CLASSIFICATION_GLYPHS[m.label] : "";
    return (
      <button
        key={m.ply}
        ref={isActive ? activeChipRef : undefined}
        type="button"
        className={`move-chip ${isActive ? "active" : ""}`}
        onClick={() => onJump(m.ply)}
        title={`Jump to ply ${m.ply}${m.label ? ` (${m.label})` : ""}${m.hasQueen ? " · Has Queen 4B commentary" : ""}`}
      >
        <span>{m.san}</span>
        {glyph && (
          <span className="move-glyph" style={isActive ? undefined : { color: m.tone }}>
            {glyph}
          </span>
        )}
        {m.hasQueen && (
          <span
            className="move-glyph"
            style={isActive ? { opacity: 0.95 } : { color: "var(--accent)" }}
            aria-label="Queen commentary available"
          >
            ♛
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="move-strip" role="navigation" aria-label="Move navigation">
      <button
        id="move-first-btn"
        type="button"
        className="nav-btn"
        onClick={onFirst}
        disabled={!canPrev}
        title="Start of game (Home)"
      >
        ⏮
      </button>
      <button
        id="move-prev-btn"
        type="button"
        className="nav-btn"
        onClick={onPrev}
        disabled={!canPrev}
        title="Previous move (←)"
      >
        ◀
      </button>
      <button
        id="move-next-btn"
        type="button"
        className="nav-btn"
        onClick={onNext}
        disabled={!canNext}
        title="Next move (→)"
      >
        ▶
      </button>
      <button
        id="move-last-btn"
        type="button"
        className="nav-btn"
        onClick={onLast}
        disabled={!canNext}
        title="Latest move (End)"
      >
        ⏭
      </button>
      <div className="move-strip-scroll">
        {pairs.length === 0 ? (
          <span className="move-strip-empty">No moves yet — click a piece or summon a bot game below</span>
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
