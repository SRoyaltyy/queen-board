import { useState } from "react";
import { DEMO_SCENARIOS, fetchChessComGames, fetchLichessGames } from "../lib/gameImport";
import type { ImportedGame } from "../lib/types";

export function GameImport({
  onLoad,
  loadedId,
}: {
  onLoad: (game: ImportedGame) => void;
  loadedId: string | null;
}) {
  const [lichessUser, setLichessUser] = useState("");
  const [chessComUser, setChessComUser] = useState("");
  const [games, setGames] = useState<ImportedGame[]>([]);
  const [loading, setLoading] = useState<"lichess" | "chesscom" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const search = async (source: "lichess" | "chesscom") => {
    setLoading(source);
    setError(null);
    try {
      const list =
        source === "lichess"
          ? await fetchLichessGames(lichessUser)
          : await fetchChessComGames(chessComUser);
      setGames(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fetch games");
      setGames([]);
    } finally {
      setLoading(null);
    }
  };

  return (
    <section className="panel" aria-label="Import games">
      <div className="panel-header">
        <h2 className="panel-title">Demo Positions &amp; Game Import</h2>
      </div>

      <div className="field-group">
        <span className="field-label">Quick Coaching Demos</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {DEMO_SCENARIOS.map((demo) => (
            <div key={demo.id} className={`game-item ${loadedId === demo.id ? "loaded" : ""}`}>
              <div className="game-meta">
                <div className="game-title">{demo.label}</div>
              </div>
              <button type="button" className="btn btn-xs" onClick={() => onLoad(demo)}>
                {loadedId === demo.id ? "Loaded" : "Load"}
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="divider" />

      <div className="field-group">
        <span className="field-label">Import from Lichess or Chess.com</span>
        <div className="fen-row">
          <input
            type="text"
            className="input"
            placeholder="Lichess username"
            value={lichessUser}
            onChange={(e) => setLichessUser(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && lichessUser.trim() && search("lichess")}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading !== null || !lichessUser.trim()}
            onClick={() => search("lichess")}
          >
            {loading === "lichess" ? "Fetching…" : "Find"}
          </button>
        </div>

        <div className="fen-row" style={{ marginTop: 6 }}>
          <input
            type="text"
            className="input"
            placeholder="Chess.com username"
            value={chessComUser}
            onChange={(e) => setChessComUser(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && chessComUser.trim() && search("chesscom")}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading !== null || !chessComUser.trim()}
            onClick={() => search("chesscom")}
          >
            {loading === "chesscom" ? "Fetching…" : "Find"}
          </button>
        </div>

        {error && <p className="text-error">{error}</p>}
      </div>

      {games.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 300, overflowY: "auto" }}>
          {games.map((g) => (
            <div key={g.id} className={`game-item ${loadedId === g.id ? "loaded" : ""}`}>
              <div className="game-meta">
                <div className="game-title">{g.label}</div>
                <div className="game-date">{g.date}</div>
              </div>
              <button type="button" className="btn btn-xs" onClick={() => onLoad(g)}>
                {loadedId === g.id ? "Loaded" : "Review"}
              </button>
            </div>
          ))}
        </div>
      )}

      <p className="field-hint" style={{ marginTop: 10 }}>
        Use ◀ ▶ above the board to step through imported games. Every position gets instant
        3-section coaching plus native Queen 4B GM analysis.
      </p>
    </section>
  );
}
