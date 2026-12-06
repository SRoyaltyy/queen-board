import { CLASSIFICATION_GLYPHS } from "../lib/chessCoach";
import type { MovePairRow } from "./MoveStrip";

export function MovesList({
  pairs,
  currentPly,
  onJump,
}: {
  pairs: MovePairRow[];
  currentPly: number;
  onJump: (ply: number) => void;
}) {
  const renderCell = (m?: MovePairRow["w"]) => {
    if (!m) return <span />;
    const glyph = m.label ? CLASSIFICATION_GLYPHS[m.label] : "";
    return (
      <button
        type="button"
        className={`move-cell-btn ${m.ply === currentPly ? "active" : ""}`}
        onClick={() => onJump(m.ply)}
      >
        <span>{m.san}</span>
        {glyph && (
          <span
            style={{
              fontSize: "0.65rem",
              fontWeight: 700,
              padding: "1px 4px",
              borderRadius: 4,
              background: m.tone,
              color: "#0b0d11",
            }}
          >
            {glyph}
          </span>
        )}
        {m.hasQueen && (
          <span
            style={{
              fontSize: "0.7rem",
              color: m.ply === currentPly ? "inherit" : "var(--accent)",
              marginLeft: 2,
            }}
            title="Has Queen 4B commentary"
          >
            ♛
          </span>
        )}
      </button>
    );
  };

  return (
    <section className="panel" aria-label="Move list">
      <div className="panel-header">
        <h2 className="panel-title">Moves</h2>
      </div>
      {pairs.length === 0 ? (
        <p className="field-hint">No moves played yet. Click a piece on the board to begin.</p>
      ) : (
        <div className="moves-grid">
          {pairs.map((p) => (
            <div key={p.n} style={{ display: "contents" }}>
              <span className="moves-num">{p.n}.</span>
              {renderCell(p.w)}
              {renderCell(p.b)}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
