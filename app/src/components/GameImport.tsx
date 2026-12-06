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
  const [lichessUser, setLichessUser] = useState(
    () => localStorage.getItem("queen-lichess-user") ?? "SRoyalty"
  );
  const [chessComUser, setChessComUser] = useState(
    () => localStorage.getItem("queen-chesscom-user") ?? "SRoyalty"
  );
  const [games, setGames] = useState<ImportedGame[]>([]);
  const [loading, setLoading] = useState<"lichess" | "chesscom" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const search = async (source: "lichess" | "chesscom", overrideUser?: string) => {
    const targetUser = overrideUser ?? (source === "lichess" ? lichessUser : chessComUser);
    setLoading(source);
    setError(null);
    try {
      if (source === "lichess") localStorage.setItem("queen-lichess-user", targetUser.trim());
      else localStorage.setItem("queen-chesscom-user", targetUser.trim());
      const list =
        source === "lichess"
          ? await fetchLichessGames(targetUser)
          : await fetchChessComGames(targetUser);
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
            id="lichess-user-input"
            type="text"
            className="input"
            placeholder="Lichess username"
            value={lichessUser}
            onChange={(e) => setLichessUser(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && lichessUser.trim() && search("lichess")}
          />
          <button
            id="lichess-find-btn"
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
            id="chesscom-user-input"
            type="text"
            className="input"
            placeholder="Chess.com username"
            value={chessComUser}
            onChange={(e) => setChessComUser(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && chessComUser.trim() && search("chesscom")}
          />
          <button
            id="chesscom-find-btn"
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
        Load any game and click <strong>Scan turning points</strong> above the board to jump
        straight to the decisive mistakes and blunders.
      </p>
    </section>
  );
}
