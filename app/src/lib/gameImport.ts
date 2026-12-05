import type { ImportedGame } from "./types";

function extractHeader(pgn: string, tag: string): string {
  return pgn.match(new RegExp(`\\[\\s*${tag}\\s+"([^"]*)"\\s*\\]`))?.[1] ?? "";
}

function makeImportedGame(pgn: string, id: string): ImportedGame {
  const white = extractHeader(pgn, "White") || "White";
  const black = extractHeader(pgn, "Black") || "Black";
  const result = extractHeader(pgn, "Result") || "*";
  const date = (extractHeader(pgn, "Date") || "").replaceAll(".", "-");
  return {
    id,
    pgn,
    white,
    black,
    result,
    date,
    label: `${white} vs ${black} · ${result}`,
  };
}

async function fetchJson(url: string, useProxy = false): Promise<any> {
  const target = useProxy ? `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}` : url;
  const res = await fetch(target);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchLichessGames(username: string, max = 15): Promise<ImportedGame[]> {
  const clean = username.trim();
  if (!clean) throw new Error("Enter a Lichess username");
  const res = await fetch(
    `https://lichess.org/api/games/user/${encodeURIComponent(clean)}?max=${max}&pgnInJson=true`,
    { headers: { Accept: "application/x-ndjson" } }
  );
  if (!res.ok) {
    throw new Error(res.status === 404 ? `No Lichess user "${clean}"` : `Lichess HTTP ${res.status}`);
  }
  const text = await res.text();
  const games: ImportedGame[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.pgn) games.push(makeImportedGame(obj.pgn, `lichess-${obj.id ?? games.length}`));
    } catch {
      // skip malformed line
    }
    if (games.length >= max) break;
  }
  if (games.length === 0) throw new Error(`No recent games found for "${clean}"`);
  return games;
}

export async function fetchChessComGames(username: string, max = 15): Promise<ImportedGame[]> {
  const clean = username.trim().toLowerCase();
  if (!clean) throw new Error("Enter a Chess.com username");
  const archivesUrl = `https://api.chess.com/pub/player/${encodeURIComponent(clean)}/games/archives`;

  let archives: string[] = [];
  try {
    archives = (await fetchJson(archivesUrl)).archives ?? [];
  } catch {
    archives = (await fetchJson(archivesUrl, true)).archives ?? [];
  }
  if (archives.length === 0) throw new Error(`No Chess.com user "${clean}" or no games yet`);

  const games: ImportedGame[] = [];
  for (const archive of [...archives].reverse()) {
    if (games.length >= max) break;
    let payload: any;
    try {
      payload = await fetchJson(archive);
    } catch {
      payload = await fetchJson(archive, true);
    }
    for (const g of payload.games ?? []) {
      if (g.pgn) games.push(makeImportedGame(g.pgn, g.url ?? `cc-${games.length}`));
      if (games.length >= max) break;
    }
  }
  if (games.length === 0) throw new Error(`No games found for "${clean}"`);
  return games.reverse();
}

export const DEMO_SCENARIOS: ImportedGame[] = [
  {
    id: "demo-ke7-blunder",
    pgn: '[White "White"]\n[Black "Black (2...Ke7 Blunder)"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Ke7 *',
    white: "White",
    black: "Black (2…Ke7 Blunder)",
    result: "*",
    date: "Demo",
    label: "Demo: 1.e4 e5 2.Nf3 Ke7 (King Blunder)",
  },
  {
    id: "demo-ke7-3d4",
    pgn: '[White "White"]\n[Black "Black (After 3.d4)"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Ke7 3. d4 *',
    white: "White",
    black: "Black (After 3.d4)",
    result: "*",
    date: "Demo",
    label: "Demo: 1.e4 e5 2.Nf3 Ke7 3.d4 (exd4 vs d6 vs Ke8)",
  },
  {
    id: "demo-italian-castle",
    pgn: '[White "Italian Opening"]\n[Black "Two Knights"]\n[Result "*"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. d3 Bc5 5. O-O *',
    white: "Italian Opening",
    black: "Two Knights",
    result: "*",
    date: "Demo",
    label: "Demo: Italian Game · King Safety & Lanes",
  },
];
