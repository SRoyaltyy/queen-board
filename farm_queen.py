#!/usr/bin/env python3
"""Continuous asymmetric Bot-vs-Bot Queen 4B commentary farmer.

Has two Stockfish bots play each other at randomized asymmetric ratings
(default 1000–2500 Elo, with a minimum rating gap so real tactical & strategic
asymmetry occurs), evaluates every position with full-strength Stockfish MultiPV=3,
queries Queen 4B natively (with game history), and logs every move to:
  - CSV (ready for direct Google Sheets import)
  - JSONL (structured records)
  - Optional live Google Sheets Web App webhook (see google_sheets/apps_script_logger.gs)

Usage:
  python3 farm_queen.py --stockfish /usr/games/stockfish --games 10
  python3 farm_queen.py --stockfish /usr/games/stockfish --continuous \\
      --min-elo 1000 --max-elo 2500 --min-gap 250 \\
      --sheet-webhook "https://script.google.com/macros/s/.../exec"
"""
from __future__ import annotations

import argparse
import csv
import json
import random
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import chess
import chess.engine

from chess_coach import build_coach_report, format_eval_white, parse_queen_output

RELAY_BRIDGE_TOPIC = "queen-board-bridge-8f3ac91d7e25"

CSV_HEADERS = [
    "timestamp",
    "game_id",
    "white_elo",
    "black_elo",
    "elo_gap",
    "ply",
    "move_num",
    "side",
    "move_san",
    "fen",
    "eval_white",
    "classification",
    "cp_loss",
    "sf_best_san",
    "sf_line_1",
    "sf_line_2",
    "sf_line_3",
    "threat",
    "grounded_summary",
    "queen_best_san",
    "queen_agrees_sf",
    "queen_eval",
    "queen_critical_line",
    "queen_explanation",
    "queen_latency_ms",
]


def discover_queen_bridge() -> str | None:
    """Read the latest live Queen bridge URL from the board's ntfy relay."""
    try:
        req = urllib.request.Request(
            f"https://ntfy.sh/{RELAY_BRIDGE_TOPIC}/json?poll=1&since=all",
            headers={"User-Agent": "queen-farmer"},
        )
        text = urllib.request.urlopen(req, timeout=15).read().decode()
        urls: list[str] = []
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line).get("message", "").strip()
                if msg.startswith("https://") and msg not in urls:
                    urls.append(msg)
            except Exception:
                pass
        for u in reversed(urls[-5:]):
            try:
                if urllib.request.urlopen(f"{u.rstrip('/')}/ping", timeout=5).status == 200:
                    return u
            except Exception:
                continue
        return None
    except Exception:
        return None


def query_queen(
    bridge_url: str,
    fen: str,
    history: list[str],
    max_tokens: int = 768,
    timeout: int = 90,
) -> tuple[dict[str, Any] | None, int, str | None]:
    t0 = time.monotonic()
    payload = json.dumps({
        "fen": fen,
        "history": history[-8:],
        "max_tokens": max_tokens,
    }).encode()
    req = urllib.request.Request(
        f"{bridge_url.rstrip('/')}/query",
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode())
        ms = int((time.monotonic() - t0) * 1000)
        return data, ms, None
    except Exception as exc:
        ms = int((time.monotonic() - t0) * 1000)
        return None, ms, str(exc)


def post_to_google_sheet(webhook_url: str, row: dict[str, Any]) -> bool:
    try:
        req = urllib.request.Request(
            webhook_url,
            data=json.dumps(row, ensure_ascii=False).encode(),
            method="POST",
            headers={"Content-Type": "text/plain; charset=utf-8"},
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            return 200 <= resp.status < 300
    except Exception as exc:
        print(f"  [sheets] webhook post failed: {exc}", flush=True)
        return False


def pick_asymmetric_elos(min_elo: int, max_elo: int, min_gap: int) -> tuple[int, int]:
    """Pick two ratings in [min_elo, max_elo] (rounded to 50) with at least `min_gap` asymmetry."""
    lo = min(min_elo, max_elo)
    hi = max(min_elo, max_elo)
    for _ in range(40):
        w = random.randrange(lo, hi + 1, 50) if hi - lo >= 50 else lo
        b = random.randrange(lo, hi + 1, 50) if hi - lo >= 50 else hi
        if abs(w - b) >= min(min_gap, max(0, hi - lo)):
            return w, b
    return lo, hi


def choose_bot_move(engine: chess.engine.SimpleEngine, board: chess.Board, elo: int) -> chess.Move:
    """Play a realistic move calibrated to `elo` (1000–2500)."""
    if elo >= 1320:
        engine.configure({"UCI_LimitStrength": True, "UCI_Elo": min(3190, elo)})
        movetime = 0.06 if elo < 1600 else 0.12 if elo < 2100 else 0.20
        res = engine.play(board, chess.engine.Limit(time=movetime))
        assert res.move is not None
        return res.move

    # Stockfish UCI_Elo floor is 1320; for 1000–1319 combine Skill Level with shallow depth + wider candidate sampling
    engine.configure({"UCI_LimitStrength": False})
    skill = max(0, min(5, round((elo - 900) / 420 * 5)))
    try:
        engine.configure({"Skill Level": skill})
    except Exception:
        pass
    if random.random() < 0.65:
        res = engine.play(board, chess.engine.Limit(depth=max(1, 1 + skill // 3)))
        assert res.move is not None
        return res.move
    # Occasional human-like 1000-Elo inaccuracy from top-8 moves at depth 4
    infos = engine.analyse(board, chess.engine.Limit(depth=4), multipv=8)
    candidates = [info["pv"][0] for info in infos if info.get("pv")]
    if len(candidates) >= 4:
        return random.choice(candidates[2:min(7, len(candidates))])
    return random.choice(list(board.legal_moves))


def analyze_full_strength(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    depth: int = 14,
) -> list[dict[str, Any]]:
    engine.configure({"UCI_LimitStrength": False})
    try:
        engine.configure({"Skill Level": 20})
    except Exception:
        pass
    infos = engine.analyse(board, chess.engine.Limit(depth=depth), multipv=3)
    pvs: list[dict[str, Any]] = []
    for info in infos:
        pv_moves = info.get("pv") or []
        if not pv_moves:
            continue
        score = info["score"].pov(board.turn)
        pvs.append({
            "move": pv_moves[0].uci(),
            "cp": score.score(mate_score=10000),
            "mate": score.mate(),
            "pv": [m.uci() for m in pv_moves[:6]],
        })
    return pvs


def pv_to_san_string(fen: str, pv_ucis: list[str], cp_mover: int | None, mate_mover: int | None) -> str:
    b = chess.Board(fen)
    turn = b.turn
    sans: list[str] = []
    for u in pv_ucis[:6]:
        try:
            m = chess.Move.from_uci(u)
            if m in b.legal_moves:
                sans.append(b.san(m))
                b.push(m)
            else:
                break
        except Exception:
            break
    cp_w = (cp_mover if turn == chess.WHITE else -cp_mover) if cp_mover is not None else None
    mate_w = (mate_mover if turn == chess.WHITE else -mate_mover) if mate_mover is not None else None
    return f"({format_eval_white(cp_w, mate_w)}) {' '.join(sans)}"


def append_csv(path: Path, row: dict[str, Any]) -> None:
    is_new = not path.exists() or path.stat().st_size == 0
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_HEADERS)
        if is_new:
            writer.writeheader()
        writer.writerow({k: row.get(k, "") for k in CSV_HEADERS})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stockfish", required=True, help="Path to Stockfish UCI binary (e.g. /usr/games/stockfish)")
    parser.add_argument("--bridge-url", default="", help="Queen bridge URL (auto-discovered via ntfy if omitted)")
    parser.add_argument("--min-elo", type=int, default=1000)
    parser.add_argument("--max-elo", type=int, default=2500)
    parser.add_argument("--min-gap", type=int, default=250, help="Minimum Elo asymmetry between the two bots")
    parser.add_argument("--depth", type=int, default=14, help="Full-strength Stockfish analysis depth")
    parser.add_argument("--max-plies", type=int, default=80, help="Max plies per game")
    parser.add_argument("--skip-opening-plies", type=int, default=4, help="Skip Queen calls on first N opening plies")
    parser.add_argument("--only-interesting", action="store_true", help="Only query Queen on inaccuracies/mistakes/blunders or sharp evals")
    parser.add_argument("--games", type=int, default=1, help="Number of games to play (ignored if --continuous)")
    parser.add_argument("--continuous", action="store_true", help="Run continuously until interrupted")
    parser.add_argument("--no-queen", action="store_true", help="Dry-run without calling Queen bridge")
    parser.add_argument("--out-csv", type=Path, default=Path("farmed_queen.csv"))
    parser.add_argument("--out-jsonl", type=Path, default=Path("farmed_queen.jsonl"))
    parser.add_argument("--sheet-webhook", default="", help="Google Apps Script Web App URL for live Google Sheets logging")
    args = parser.parse_args()

    bridge_url = args.bridge_url.strip()
    if not bridge_url and not args.no_queen:
        bridge_url = discover_queen_bridge() or ""
        if bridge_url:
            print(f"[relay] Auto-discovered Queen bridge: {bridge_url}", flush=True)
        else:
            print("[relay] No active Queen bridge found; running Stockfish-only unless --bridge-url is provided.", flush=True)

    bot_engine = chess.engine.SimpleEngine.popen_uci(args.stockfish)
    eval_engine = chess.engine.SimpleEngine.popen_uci(args.stockfish)

    game_idx = 0
    try:
        while args.continuous or game_idx < args.games:
            game_idx += 1
            w_elo, b_elo = pick_asymmetric_elos(args.min_elo, args.max_elo, args.min_gap)
            game_id = f"farm-{int(time.time())}-{game_idx}"
            print(f"\n=== Game {game_idx} ({game_id}): White {w_elo} Elo vs Black {b_elo} Elo (gap {abs(w_elo - b_elo)}) ===", flush=True)

            board = chess.Board()
            history: list[str] = []
            prev_pvs = analyze_full_strength(eval_engine, board, depth=args.depth)

            for ply in range(1, args.max_plies + 1):
                if board.is_game_over():
                    break

                prev_fen = board.fen()
                mover = board.turn
                mover_elo = w_elo if mover == chess.WHITE else b_elo
                move_num = board.fullmove_number
                side_str = "White" if mover == chess.WHITE else "Black"

                mv = choose_bot_move(bot_engine, board, mover_elo)
                move_san = board.san(mv)
                history.append(prev_fen)
                board.push(mv)

                curr_pvs = analyze_full_strength(eval_engine, board, depth=args.depth)

                prev_eval_w = (
                    (prev_pvs[0]["cp"] if mover == chess.WHITE else -prev_pvs[0]["cp"])
                    if prev_pvs and prev_pvs[0]["cp"] is not None
                    else None
                )
                curr_eval_w = (
                    (curr_pvs[0]["cp"] if board.turn == chess.WHITE else -curr_pvs[0]["cp"])
                    if curr_pvs and curr_pvs[0]["cp"] is not None
                    else None
                )
                curr_mate_w = (
                    (curr_pvs[0]["mate"] if board.turn == chess.WHITE else -curr_pvs[0]["mate"])
                    if curr_pvs and curr_pvs[0]["mate"] is not None
                    else None
                )
                prev_best_uci = prev_pvs[0]["move"] if prev_pvs else None
                second_best_mover = prev_pvs[1]["cp"] if len(prev_pvs) > 1 else None

                report = build_coach_report(
                    fen=board.fen(),
                    pvs=curr_pvs,
                    prev_fen=prev_fen,
                    last_move_uci=mv.uci(),
                    prev_eval_cp_white=prev_eval_w,
                    curr_eval_cp_white=curr_eval_w,
                    curr_mate_white=curr_mate_w,
                    prev_best_uci=prev_best_uci,
                    second_best_cp_mover=second_best_mover,
                )

                cls = report["game_state"].get("classification") or {}
                cls_label = cls.get("label", "good")
                cp_loss = cls.get("cp_loss", 0)

                should_ask_queen = (
                    bool(bridge_url)
                    and not args.no_queen
                    and ply > args.skip_opening_plies
                    and (
                        not args.only_interesting
                        or cls_label in ("inaccuracy", "mistake", "blunder")
                        or abs(curr_eval_w or 0) >= 150
                    )
                )

                q_parsed = None
                q_ms = 0
                if should_ask_queen:
                    q_raw, q_ms, q_err = query_queen(bridge_url, board.fen(), history)
                    if q_raw:
                        q_parsed = parse_queen_output(
                            q_raw.get("explanation") or q_raw.get("text") or "",
                            fen=board.fen(),
                            best_move_uci=q_raw.get("best_move_uci"),
                            critical_line=q_raw.get("critical_line"),
                        )
                    elif q_err:
                        print(f"  [queen] ply {ply} failed ({q_err})", flush=True)

                sf_best = report["best_move"]["san"] if report.get("best_move") else ""
                sf_lines = [
                    pv_to_san_string(board.fen(), p["pv"], p["cp"], p["mate"])
                    for p in curr_pvs[:3]
                ]
                while len(sf_lines) < 3:
                    sf_lines.append("")

                q_best = q_parsed["best_move_san"] if q_parsed else ""
                row = {
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "game_id": game_id,
                    "white_elo": w_elo,
                    "black_elo": b_elo,
                    "elo_gap": abs(w_elo - b_elo),
                    "ply": ply,
                    "move_num": move_num,
                    "side": side_str,
                    "move_san": move_san,
                    "fen": board.fen(),
                    "eval_white": format_eval_white(curr_eval_w, curr_mate_w),
                    "classification": cls_label,
                    "cp_loss": cp_loss,
                    "sf_best_san": sf_best,
                    "sf_line_1": sf_lines[0],
                    "sf_line_2": sf_lines[1],
                    "sf_line_3": sf_lines[2],
                    "threat": "",
                    "grounded_summary": report["game_state"]["headline"] + " " + " ".join(report["game_state"]["bullets"][:2]),
                    "queen_best_san": q_best or "",
                    "queen_agrees_sf": str(bool(q_best and sf_best and q_best == sf_best)) if q_best else "",
                    "queen_eval": (q_parsed.get("evaluation") or "") if q_parsed else "",
                    "queen_critical_line": " ".join(q_parsed.get("critical_line_san", [])) if q_parsed else "",
                    "queen_explanation": (q_parsed.get("analysis_clean") or "") if q_parsed else "",
                    "queen_latency_ms": q_ms if should_ask_queen else "",
                }

                append_csv(args.out_csv, row)
                with args.out_jsonl.open("a", encoding="utf-8") as jf:
                    jf.write(json.dumps(row, ensure_ascii=False) + "\n")
                if args.sheet_webhook:
                    post_to_google_sheet(args.sheet_webhook, row)

                q_tag = f" | Queen={q_best} ({q_ms}ms)" if q_best else ""
                print(
                    f"  ply {ply:2d} {move_num}{'.' if mover == chess.WHITE else '...'} {move_san:6s} "
                    f"[{cls_label:10s}] eval={row['eval_white']:6s} SF#1={sf_best:6s}{q_tag}",
                    flush=True,
                )
                prev_pvs = curr_pvs

            print(f"Game {game_id} finished: {board.result()} ({ply} plies)", flush=True)
    finally:
        bot_engine.quit()
        eval_engine.quit()


if __name__ == "__main__":
    main()
