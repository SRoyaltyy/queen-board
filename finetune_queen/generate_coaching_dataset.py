#!/usr/bin/env python3
"""Generate a verified 3-section chess coaching dataset for LoRA fine-tuning Queen.

Outputs JSONL records with:
  - fen: current position FEN
  - history: chronological prior FENs (for LC0's 8-ply history planes)
  - prompt: structured coaching prompt
  - target_human: clean 3-section coaching text in standard SAN
  - target_pov: same target with moves/squares aligned to Queen's POV format

Usage:
  python3 finetune_queen/generate_coaching_dataset.py --use-demos --output data/demo.jsonl
  python3 finetune_queen/generate_coaching_dataset.py --pgn games.pgn --stockfish /usr/games/stockfish --output data/train.jsonl
"""
from __future__ import annotations

import argparse
import io
import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any

import chess
import chess.engine
import chess.pgn

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from chess_coach import (  # noqa: E402
    build_coach_report,
    build_synthesizer_messages,
    merge_synthesizer_json,
)

COACH_TRAIN_PROMPT = (
    "Coach the player on this chess position in 3 concise sections: "
    "GAME_STATE, BEST_MOVE_PLAN, and OPTION_COMPARISON, followed by BEST_MOVE and CRITICAL_LINE."
)

DEMO_PGNS = [
    """[Event "Bongcloud Blunder"]
[White "White"]
[Black "Black"]
[Result "*"]

1. e4 e5 2. Nf3 Ke7 3. d4 exd4 4. Nxd4 d6 *
""",
    """[Event "Italian Game"]
[White "White"]
[Black "Black"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. d3 Bc5 5. O-O O-O 6. c3 d6 *
""",
    """[Event "Queens Gambit"]
[White "White"]
[Black "Black"]
[Result "*"]

1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 5. e3 O-O 6. Nf3 Nbd7 *
""",
]


def _pov_square_token(sq: int, pov: chess.Color) -> str:
    idx = (sq if pov == chess.WHITE else sq ^ 56) + 1
    return f"<SQUARE_{idx}>"


def _pov_piece_token(piece: chess.Piece, pov: chess.Color) -> str:
    side = "M" if piece.color == pov else "O"
    sym = piece.symbol().upper()
    return f"<PIECE_{side}{sym}>"


def move_to_pov_tokens(board: chess.Board, move: chess.Move, pov: chess.Color) -> str:
    """Encode a legal move using Queen's exact POV token grammar."""
    piece = board.piece_at(move.from_square)
    assert piece is not None
    toks = _pov_piece_token(piece, pov) + _pov_square_token(move.from_square, pov)
    if board.is_en_passant(move):
        toks += _pov_piece_token(chess.Piece(chess.PAWN, not piece.color), pov)
    elif board.is_capture(move):
        victim = board.piece_at(move.to_square)
        if victim:
            toks += _pov_piece_token(victim, pov)
    toks += _pov_square_token(move.to_square, pov)
    if move.promotion:
        toks += _pov_piece_token(chess.Piece(move.promotion, piece.color), pov)
    return toks


def line_to_pov_tokens(board: chess.Board, ucis: list[str]) -> str:
    pov = board.turn
    sim = board.copy(stack=False)
    parts: list[str] = []
    for u in ucis[:6]:
        try:
            mv = chess.Move.from_uci(u)
            if mv not in sim.legal_moves:
                break
            parts.append(move_to_pov_tokens(sim, mv, pov))
            sim.push(mv)
        except Exception:
            break
    return " ".join(parts)


def format_training_target(report: dict[str, Any], board: chess.Board, pov_tokens: bool = False) -> str:
    gs = report["game_state"]
    bm = report.get("best_move")
    comps = report.get("comparisons", [])
    missed = report.get("missed_opportunity")

    state_lines = [gs.get("coach_summary") or gs["headline"]]
    for b in gs.get("bullets", [])[:4]:
        state_lines.append(f"- {b}")
    if missed:
        state_lines.append(f"- Better previous move: {missed['why_better']}")

    if bm:
        tags = ", ".join(bm.get("goal_tags", []))
        plan_lines = [
            f"Best move: {bm['san']} ({bm['eval_display']}) [{tags}]",
            bm["rationale"],
        ]
        if bm.get("follow_up_note"):
            plan_lines.append(bm["follow_up_note"])
    else:
        plan_lines = ["No legal moves available."]

    comp_lines = [f"- {c['summary']}" for c in comps] or ["- Only one clear forcing option."]

    best_field = ""
    crit_field = ""
    if bm:
        if pov_tokens:
            mv = chess.Move.from_uci(bm["uci"])
            best_field = move_to_pov_tokens(board, mv, board.turn)
            # Reconstruct PV UCI from follow_up_san
            sim = board.copy(stack=False)
            pv_ucis = []
            for s in bm.get("follow_up_san", []):
                try:
                    m = sim.parse_san(s)
                    pv_ucis.append(m.uci())
                    sim.push(m)
                except Exception:
                    break
            crit_field = line_to_pov_tokens(board, pv_ucis)
        else:
            best_field = bm["san"]
            crit_field = " ".join(bm.get("follow_up_san", [bm["san"]]))

    return (
        f"GAME_STATE:\n" + "\n".join(state_lines) + "\n"
        f"BEST_MOVE_PLAN:\n" + "\n".join(plan_lines) + "\n"
        f"OPTION_COMPARISON:\n" + "\n".join(comp_lines) + "\n"
        f"BEST_MOVE: {best_field}\n"
        f"CRITICAL_LINE: {crit_field}"
    )


def analyze_with_stockfish(
    engine: chess.engine.SimpleEngine | None,
    board: chess.Board,
    depth: int = 14,
) -> list[dict[str, Any]]:
    if engine is None:
        # Lightweight fallback when generating demo samples without a Stockfish binary
        moves = list(board.legal_moves)[:3]
        return [{"move": m.uci(), "cp": 0, "mate": None, "pv": [m.uci()]} for m in moves]

    infos = engine.analyse(board, chess.engine.Limit(depth=depth), multipv=3)
    pvs: list[dict[str, Any]] = []
    for info in infos:
        pv_moves = info.get("pv") or []
        if not pv_moves:
            continue
        score = info["score"].pov(board.turn)
        mate = score.mate()
        cp = score.score(mate_score=10000)
        pvs.append({
            "move": pv_moves[0].uci(),
            "cp": cp if cp is not None else 0,
            "mate": mate,
            "pv": [m.uci() for m in pv_moves[:6]],
        })
    return pvs


def maybe_polish_llm(report: dict[str, Any]) -> dict[str, Any]:
    url = os.environ.get("COACH_LLM_API_URL", "").strip()
    key = os.environ.get("COACH_LLM_API_KEY", "").strip()
    model = os.environ.get("COACH_LLM_MODEL", "gpt-4o-mini").strip()
    if not url or not key:
        return report
    messages = build_synthesizer_messages(report)
    payload = json.dumps({"model": model, "messages": messages, "temperature": 0.3, "max_tokens": 450}).encode()
    req = urllib.request.Request(
        url, data=payload, method="POST",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            body = json.loads(resp.read().decode())
        return merge_synthesizer_json(report, body["choices"][0]["message"]["content"], model)
    except Exception:
        return report


def iter_games(pgn_path: Path | None, use_demos: bool):
    if use_demos:
        for text in DEMO_PGNS:
            g = chess.pgn.read_game(io.StringIO(text))
            if g:
                yield g
    if pgn_path:
        with pgn_path.open("r", encoding="utf-8", errors="ignore") as f:
            while True:
                g = chess.pgn.read_game(f)
                if g is None:
                    break
                yield g


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pgn", type=Path, help="Input PGN file with games to sample")
    parser.add_argument("--use-demos", action="store_true", help="Include built-in demo games")
    parser.add_argument("--stockfish", type=Path, help="Path to Stockfish UCI binary for MultiPV")
    parser.add_argument("--depth", type=int, default=14, help="Stockfish search depth")
    parser.add_argument("--max-positions", type=int, default=500)
    parser.add_argument("--polish-with-llm", action="store_true", help="Polish prose via COACH_LLM_API_*")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    if not args.pgn and not args.use_demos:
        parser.error("Provide --pgn <file> or --use-demos")

    if not args.stockfish:
        print(
            "[warn] Running without --stockfish (dry-run schema mode with dummy 0.00 evals). "
            "Pass --stockfish /path/to/stockfish for real training datasets.",
            file=sys.stderr,
        )
    engine = chess.engine.SimpleEngine.popen_uci(str(args.stockfish)) if args.stockfish else None
    args.output.parent.mkdir(parents=True, exist_ok=True)
    written = 0

    try:
        with args.output.open("w", encoding="utf-8") as out_f:
            for game in iter_games(args.pgn, args.use_demos):
                board = game.board()
                history: list[str] = []
                prev_pvs = analyze_with_stockfish(engine, board, depth=args.depth)

                for move in game.mainline_moves():
                    if written >= args.max_positions:
                        break
                    prev_fen = board.fen()
                    prev_turn = board.turn
                    prev_eval_white = (
                        (prev_pvs[0]["cp"] if prev_turn == chess.WHITE else -prev_pvs[0]["cp"])
                        if prev_pvs
                        else None
                    )
                    prev_best_uci = prev_pvs[0]["move"] if prev_pvs else None
                    second_best_mover = prev_pvs[1]["cp"] if len(prev_pvs) > 1 else None

                    history.append(prev_fen)
                    board.push(move)
                    curr_pvs = analyze_with_stockfish(engine, board, depth=args.depth)
                    curr_eval_white = (
                        (curr_pvs[0]["cp"] if board.turn == chess.WHITE else -curr_pvs[0]["cp"])
                        if curr_pvs
                        else None
                    )

                    report = build_coach_report(
                        fen=board.fen(),
                        pvs=curr_pvs,
                        prev_fen=prev_fen,
                        last_move_uci=move.uci(),
                        prev_eval_cp_white=prev_eval_white,
                        curr_eval_cp_white=curr_eval_white,
                        prev_best_uci=prev_best_uci,
                        second_best_cp_mover=second_best_mover,
                    )
                    if args.polish_with_llm:
                        report = maybe_polish_llm(report)

                    rec = {
                        "fen": board.fen(),
                        "history": history[-8:],
                        "prompt": COACH_TRAIN_PROMPT,
                        "target_human": format_training_target(report, board, pov_tokens=False),
                        "target_pov": format_training_target(report, board, pov_tokens=True),
                    }
                    out_f.write(json.dumps(rec, ensure_ascii=False) + "\n")
                    written += 1
                    prev_pvs = curr_pvs
                if written >= args.max_positions:
                    break
    finally:
        if engine:
            engine.quit()

    print(f"Wrote {written} coaching training examples to {args.output}")


if __name__ == "__main__":
    main()
