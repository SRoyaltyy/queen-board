#!/usr/bin/env python3
"""Grounded chess coaching wrapper for Queen (princeton-nlp/queen_pawn-8).

Combines three sources into concise, structured, non-truncated coaching:
  1. Deterministic ground-truth board & move-delta facts via python-chess
     (castling loss, king exposure, self-blocked pieces, hanging material,
     space/outposts/open lanes, tactical threats).
  2. Stockfish MultiPV lines and centipawn/mate evaluations.
  3. Native Queen 4B analysis (parsed from its 5 structured fields and
     cleaned from verbose POV-decoded prose into crisp SAN).

Output schema (always complete, never truncated):
  - game_state: Current position diagnosis + concrete impact of the last move.
  - best_move: Top recommendation with strategic goal tags, rationale, and
    concrete follow-up plan.
  - comparisons: Option A vs Option B (vs Option C) + Played vs Best when
    applicable.
  - queen_analysis: Cleaned & structured Queen 4B output (when available).
"""
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from typing import Any

import chess


PIECE_NAMES = {
    chess.PAWN: "pawn",
    chess.KNIGHT: "knight",
    chess.BISHOP: "bishop",
    chess.ROOK: "rook",
    chess.QUEEN: "queen",
    chess.KING: "king",
}

PIECE_VALUES = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 0,
}

CENTER_SQUARES = {chess.D4, chess.E4, chess.D5, chess.E5}
EXTENDED_CENTER = {
    chess.C3, chess.D3, chess.E3, chess.F3,
    chess.C4, chess.D4, chess.E4, chess.F4,
    chess.C5, chess.D5, chess.E5, chess.F5,
    chess.C6, chess.D6, chess.E6, chess.F6,
}

# Queen's 5 native output fields (from utils/analysis.py in princeton-nlp/queen_pawn-8)
QUEEN_FIELD_RE = re.compile(
    r"(?ms)^(?P<name>ANALYSIS|BEST_MOVE|CRITICAL_LINE|PROMISING_MOVES|EVALUATION):\s*"
    r"(?P<body>.*?)(?=^(?:ANALYSIS|BEST_MOVE|CRITICAL_LINE|PROMISING_MOVES|EVALUATION):|\Z)"
)

# Verbose prose emitted by Queen's Translator.decode_absolute():
# e.g. "black pawn e5 takes white pawn d4", "white knight f3-e5"
_VERBOSE_CAPTURE_RE = re.compile(
    r"\b(?:white|black)\s+(pawn|knight|bishop|rook|queen|king)\s+"
    r"([a-h][1-8])\s+takes\s+(?:white|black)\s+(?:pawn|knight|bishop|rook|queen|king)\s+"
    r"([a-h][1-8])\b",
    re.IGNORECASE,
)
_VERBOSE_MOVE_RE = re.compile(
    r"\b(?:white|black)\s+(pawn|knight|bishop|rook|queen|king)\s+"
    r"([a-h][1-8])-([a-h][1-8])\b",
    re.IGNORECASE,
)
_PIECE_LETTER = {
    "pawn": "",
    "knight": "N",
    "bishop": "B",
    "rook": "R",
    "queen": "Q",
    "king": "K",
}

CLASSIFICATION_TONES = {
    "brilliant": "#e879f9",
    "great": "#84cc16",
    "best": "#22d3ee",
    "good": "#94a3b8",
    "inaccuracy": "#facc15",
    "mistake": "#fb923c",
    "blunder": "#ef4444",
}


def expected_winrate(cp: float) -> float:
    """Lichess-style expected win probability in [0, 100] from centipawns."""
    clamped = max(-3000.0, min(3000.0, float(cp)))
    return 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * clamped)) - 1.0)


def format_eval_white(cp_white: float | None, mate_white: int | None = None) -> str:
    if mate_white is not None:
        return f"+M{abs(mate_white)}" if mate_white > 0 else f"-M{abs(mate_white)}"
    if cp_white is None:
        return "—"
    pawns = cp_white / 100.0
    if abs(pawns) < 0.05:
        return "0.00"
    return f"{pawns:+.2f}"


def zone_name(square: int) -> str:
    file_idx = chess.square_file(square)
    rank_idx = chess.square_rank(square)
    if square in CENTER_SQUARES:
        return "the center (d4–e5)"
    if square in EXTENDED_CENTER:
        if file_idx == 2:
            return "the central-queenside (c–d files)"
        if file_idx == 5:
            return "the central-kingside (e–f files)"
        return "the center (d–e files)"
    if file_idx <= 2:
        return "the queenside (a–c files)"
    if file_idx >= 5:
        return "the kingside (f–h files)"
    if 2 <= rank_idx <= 5:
        return "the center (d–e files)"
    return "the central files (d–e)"


def color_name(color: chess.Color) -> str:
    return "White" if color == chess.WHITE else "Black"


def piece_label(board: chess.Board, sq: int) -> str:
    p = board.piece_at(sq)
    if p is None:
        return chess.square_name(sq)
    return f"{color_name(p.color)} {PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}"


def short_piece_sq(piece: chess.Piece, sq: int) -> str:
    return f"{PIECE_NAMES[piece.piece_type]} on {chess.square_name(sq)}"


def classify_move(
    played_uci: str,
    prev_best_uci: str | None,
    prev_mover_cp: float | None,
    after_mover_cp: float | None,
    second_best_mover_cp: float | None = None,
) -> dict[str, Any]:
    """Classify a move using win-rate drop and centipawn loss (mover POV).

    Fixes the classic sign/threshold issues where a -3.0 pawn blunder like
    2...Ke7 was only rated 'mistake'.
    """
    is_best = bool(prev_best_uci and played_uci[:4] == prev_best_uci[:4])
    if prev_mover_cp is None or after_mover_cp is None:
        label = "best" if is_best else "good"
        return {
            "label": label,
            "tone": CLASSIFICATION_TONES[label],
            "cp_loss": 0,
            "win_drop": 0.0,
        }

    cp_loss = 0 if is_best else max(0, int(round(prev_mover_cp - after_mover_cp)))
    win_before = expected_winrate(prev_mover_cp)
    win_after = expected_winrate(after_mover_cp)
    win_drop = 0.0 if is_best else max(0.0, win_before - win_after)

    gap_to_second = (
        (prev_mover_cp - second_best_mover_cp)
        if second_best_mover_cp is not None
        else 0.0
    )

    if is_best and gap_to_second >= 180 and prev_mover_cp >= -50:
        label = "brilliant"
    elif is_best or (cp_loss <= 15 and win_drop < 2.0):
        label = "best"
    elif cp_loss <= 45 and win_drop < 4.5:
        label = "great"
    elif cp_loss <= 90 and win_drop < 8.5:
        label = "good"
    elif cp_loss <= 170 and win_drop < 14.0:
        label = "inaccuracy"
    elif cp_loss <= 260 and win_drop < 21.0:
        label = "mistake"
    else:
        label = "blunder"

    return {
        "label": label,
        "tone": CLASSIFICATION_TONES[label],
        "cp_loss": cp_loss,
        "win_drop": round(win_drop, 1),
    }


def _piece_mobility(board: chess.Board, color: chess.Color) -> dict[int, set[int]]:
    """Return pseudo-legal reachable target squares per occupied square for `color`."""
    saved_turn = board.turn
    board.turn = color
    mob: dict[int, set[int]] = {}
    for sq in chess.SQUARES:
        p = board.piece_at(sq)
        if p is not None and p.color == color:
            mob[sq] = set()
    for mv in board.pseudo_legal_moves:
        if mv.from_square in mob:
            mob[mv.from_square].add(mv.to_square)
    board.turn = saved_turn
    return mob


def _is_hanging_or_underdefended(board: chess.Board, sq: int) -> tuple[bool, list[int], list[int]]:
    """Return (is_vulnerable, attackers, defenders) for piece at `sq`."""
    p = board.piece_at(sq)
    if p is None or p.piece_type == chess.KING:
        return False, [], []
    attackers = list(board.attackers(not p.color, sq))
    if not attackers:
        return False, [], []
    defenders = list(board.attackers(p.color, sq))
    if not defenders:
        return True, attackers, defenders
    # Vulnerable if attacked by a strictly lower-value piece
    min_attacker_val = min(PIECE_VALUES[board.piece_at(a).piece_type] for a in attackers if board.piece_at(a))
    if min_attacker_val < PIECE_VALUES[p.piece_type]:
        return True, attackers, defenders
    if len(attackers) > len(defenders):
        return True, attackers, defenders
    return False, attackers, defenders


def _is_outpost_square(board: chess.Board, sq: int, color: chess.Color) -> bool:
    """True if `sq` is in rank 4-6 (for White) / 3-5 (for Black), defended by a
    friendly pawn, and cannot be attacked by any enemy pawn on adjacent files."""
    rank = chess.square_rank(sq)
    file_idx = chess.square_file(sq)
    if color == chess.WHITE and not (3 <= rank <= 5):
        return False
    if color == chess.BLACK and not (2 <= rank <= 4):
        return False

    # Supported by friendly pawn?
    pawn_rank = rank - 1 if color == chess.WHITE else rank + 1
    supported = False
    for df in (-1, 1):
        nf = file_idx + df
        if 0 <= nf <= 7 and 0 <= pawn_rank <= 7:
            adj = chess.square(nf, pawn_rank)
            p = board.piece_at(adj)
            if p and p.color == color and p.piece_type == chess.PAWN:
                supported = True
                break
    if not supported:
        return False

    # Can any enemy pawn ever advance to attack `sq`?
    enemy = not color
    for df in (-1, 1):
        nf = file_idx + df
        if not (0 <= nf <= 7):
            continue
        if color == chess.WHITE:
            check_ranks = range(rank + 1, 7)
        else:
            check_ranks = range(1, rank)
        for nr in check_ranks:
            p = board.piece_at(chess.square(nf, nr))
            if p and p.color == enemy and p.piece_type == chess.PAWN:
                return False
    return True


def _material_balance(board: chess.Board) -> int:
    """White minus Black material in pawns."""
    total = 0
    for sq in chess.SQUARES:
        p = board.piece_at(sq)
        if p:
            val = PIECE_VALUES[p.piece_type]
            total += val if p.color == chess.WHITE else -val
    return total


def _developed_minors(board: chess.Board, color: chess.Color) -> int:
    home_rank = 0 if color == chess.WHITE else 7
    count = 0
    for sq in chess.SQUARES:
        p = board.piece_at(sq)
        if p and p.color == color and p.piece_type in (chess.KNIGHT, chess.BISHOP):
            if chess.square_rank(sq) != home_rank:
                count += 1
    return count


def _count_queens_and_minors(board: chess.Board) -> int:
    return sum(
        1
        for sq in chess.SQUARES
        if (p := board.piece_at(sq)) and p.piece_type in (chess.QUEEN, chess.ROOK, chess.BISHOP, chess.KNIGHT)
    )


def _describe_position_standing(cp_white: float | None, mate_white: int | None) -> str:
    if mate_white is not None:
        side = "White" if mate_white > 0 else "Black"
        return f"{side} has forced mate in {abs(mate_white)}"
    if cp_white is None:
        return "Position evaluation pending"
    if abs(cp_white) < 35:
        return "The position is roughly equal"
    side = "White" if cp_white > 0 else "Black"
    mag = abs(cp_white)
    if mag < 100:
        return f"{side} holds a slight edge ({format_eval_white(cp_white)})"
    if mag < 200:
        return f"{side} has a clear advantage ({format_eval_white(cp_white)})"
    if mag < 350:
        return f"{side} is winning ({format_eval_white(cp_white)})"
    return f"{side} has a decisive winning advantage ({format_eval_white(cp_white)})"


def analyze_game_state(
    fen: str,
    prev_fen: str | None = None,
    last_move_uci: str | None = None,
    prev_eval_cp_white: float | None = None,
    curr_eval_cp_white: float | None = None,
    curr_mate_white: int | None = None,
    prev_best_uci: str | None = None,
    second_best_cp_mover: float | None = None,
) -> dict[str, Any]:
    """Produce Section 1: Current Game State (including exact impact of last move)."""
    board = chess.Board(fen)
    bullets: list[str] = []
    tags: list[str] = []
    classification = None
    last_move_san = None
    mover_color: chess.Color | None = None

    if prev_fen and last_move_uci:
        try:
            prev_board = chess.Board(prev_fen)
            mv = chess.Move.from_uci(last_move_uci)
            if mv in prev_board.legal_moves:
                mover_color = prev_board.turn
                opp_color = not mover_color
                mover_str = color_name(mover_color)
                opp_str = color_name(opp_color)
                moved_piece = prev_board.piece_at(mv.from_square)
                captured_piece = (
                    chess.Piece(chess.PAWN, opp_color)
                    if prev_board.is_en_passant(mv)
                    else prev_board.piece_at(mv.to_square)
                )
                last_move_san = prev_board.san(mv)

                # Eval conversion to mover's POV
                prev_mover_cp = (
                    (prev_eval_cp_white if mover_color == chess.WHITE else -prev_eval_cp_white)
                    if prev_eval_cp_white is not None
                    else None
                )
                after_mover_cp = (
                    (curr_eval_cp_white if mover_color == chess.WHITE else -curr_eval_cp_white)
                    if curr_eval_cp_white is not None
                    else None
                )
                classification = classify_move(
                    last_move_uci,
                    prev_best_uci,
                    prev_mover_cp,
                    after_mover_cp,
                    second_best_cp_mover,
                )

                # 1. Castling rights lost (without actually castling!)
                was_castling = prev_board.is_castling(mv)
                had_ks = prev_board.has_kingside_castling_rights(mover_color)
                had_qs = prev_board.has_queenside_castling_rights(mover_color)
                now_ks = board.has_kingside_castling_rights(mover_color)
                now_qs = board.has_queenside_castling_rights(mover_color)

                lost_castling = False
                if was_castling:
                    side_word = "kingside" if prev_board.is_kingside_castling(mv) else "queenside"
                    tags.append("Castled")
                    bullets.append(
                        f"{mover_str} castled {side_word}, tucking the king into safety and activating the rook."
                    )
                elif (had_ks and not now_ks) or (had_qs and not now_qs):
                    lost_castling = True
                    tags.append("Lost castling")
                    if had_ks and had_qs and not now_ks and not now_qs:
                        bullets.append(
                            f"Forfeited all castling rights by moving the king off {chess.square_name(mv.from_square)}."
                        )
                    elif had_ks and not now_ks:
                        bullets.append("Forfeited kingside castling rights.")
                    else:
                        bullets.append("Forfeited queenside castling rights.")

                # 2. King exposure in opening/middlegame
                non_pawn_pieces = _count_queens_and_minors(board)
                king_exposed = False
                if (
                    moved_piece
                    and moved_piece.piece_type == chess.KING
                    and not was_castling
                    and non_pawn_pieces >= 6
                ):
                    to_rank = chess.square_rank(mv.to_square)
                    to_file = chess.square_file(mv.to_square)
                    back_rank = 0 if mover_color == chess.WHITE else 7
                    if to_rank != back_rank and 2 <= to_file <= 5:
                        king_exposed = True
                        tags.append("Exposed king")
                        bullets.append(
                            f"Moves the {mover_str.lower()} king onto {chess.square_name(mv.to_square)}, "
                            f"an exposed central square vulnerable to checks and tactical attacks while queens remain on the board."
                        )

                # 3. Self-blocking / piece obstruction (e.g., 2...Ke7 blocking Qd8 & Bf8!)
                mob_before = _piece_mobility(prev_board, mover_color)
                mob_after = _piece_mobility(board, mover_color)
                blocked_pieces: list[str] = []
                freed_pieces: list[str] = []
                for sq in chess.SQUARES:
                    if sq in (mv.from_square, mv.to_square):
                        continue
                    p = board.piece_at(sq)
                    if not p or p.color != mover_color or p.piece_type in (chess.PAWN, chess.KING):
                        continue
                    before_cnt = len(mob_before.get(sq, set()))
                    after_cnt = len(mob_after.get(sq, set()))
                    if before_cnt - after_cnt >= 2:
                        blocked_pieces.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
                    elif after_cnt - before_cnt >= 3:
                        freed_pieces.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")

                if blocked_pieces:
                    tags.append("Blocks own pieces")
                    joined = " and ".join(blocked_pieces) if len(blocked_pieces) <= 2 else ", ".join(blocked_pieces[:-1]) + f", and {blocked_pieces[-1]}"
                    bullets.append(
                        f"Directly blocks {mover_str}'s own {joined}, cutting off their development lanes."
                    )

                # 4. Hanging / undefended pieces left for the opponent!
                hanging_own: list[str] = []
                for sq in chess.SQUARES:
                    p = board.piece_at(sq)
                    if p and p.color == mover_color and p.piece_type != chess.KING:
                        vuln, atk, defs = _is_hanging_or_underdefended(board, sq)
                        if vuln:
                            if not defs:
                                hanging_own.append(f"undefended {PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
                            else:
                                hanging_own.append(f"under-defended {PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
                if hanging_own:
                    tags.append("Hanging target")
                    bullets.append(
                        f"Leaves {mover_str}'s {', '.join(hanging_own[:2])} vulnerable to immediate capture by {opp_str}."
                    )

                # 5. Did the move accomplish ANY constructive purpose?
                created_threats: list[str] = []
                for sq in chess.SQUARES:
                    p = board.piece_at(sq)
                    if p and p.color == opp_color and p.piece_type != chess.KING:
                        if board.is_attacked_by(mover_color, sq) and not prev_board.is_attacked_by(mover_color, sq):
                            vuln, _, _ = _is_hanging_or_underdefended(board, sq)
                            if vuln or PIECE_VALUES[p.piece_type] >= 3:
                                created_threats.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")

                developed_minor = (
                    moved_piece is not None
                    and moved_piece.piece_type in (chess.KNIGHT, chess.BISHOP)
                    and chess.square_rank(mv.from_square) == (0 if mover_color == chess.WHITE else 7)
                    and chess.square_rank(mv.to_square) != chess.square_rank(mv.from_square)
                )
                claimed_center = mv.to_square in CENTER_SQUARES and moved_piece and moved_piece.piece_type != chess.KING
                gave_check = board.is_check()

                has_positive_purpose = bool(
                    captured_piece
                    or was_castling
                    or developed_minor
                    or claimed_center
                    or created_threats
                    or freed_pieces
                    or gave_check
                )

                if classification["label"] in ("blunder", "mistake") and not has_positive_purpose:
                    tags.append("No compensation")
                    bullets.append(
                        f"Serves no offensive or defensive purpose — a net-negative move that immediately shifts the evaluation to {format_eval_white(curr_eval_cp_white, curr_mate_white)}."
                    )
                elif classification["label"] in ("brilliant", "great", "best", "good", "inaccuracy"):
                    if captured_piece:
                        bullets.append(
                            f"Captures {opp_str}'s {PIECE_NAMES[captured_piece.piece_type]} on {chess.square_name(mv.to_square)}."
                        )
                    if developed_minor:
                        bullets.append(
                            f"Develops the {PIECE_NAMES[moved_piece.piece_type]} toward {zone_name(mv.to_square)}."
                        )
                    elif claimed_center and moved_piece and moved_piece.piece_type == chess.PAWN:
                        bullets.append(
                            f"Stakes a direct claim in {zone_name(mv.to_square)}."
                        )
                    if freed_pieces and not blocked_pieces:
                        bullets.append(
                            f"Opens lanes for {mover_str}'s {' and '.join(freed_pieces[:2])}."
                        )
                    if created_threats:
                        bullets.append(
                            f"Applies immediate pressure to {opp_str}'s {' and '.join(created_threats[:2])}."
                        )
                    if gave_check:
                        bullets.append(f"Delivers check, forcing {opp_str} to respond immediately.")

                # 6. Eval swing summary if significant
                if prev_eval_cp_white is not None and curr_eval_cp_white is not None:
                    if classification["cp_loss"] >= 100:
                        bullets.append(
                            f"Evaluation swung from {format_eval_white(prev_eval_cp_white)} to {format_eval_white(curr_eval_cp_white)} "
                            f"(costing {classification['cp_loss'] / 100:.2f} pawns / {classification['win_drop']:.0f}% win chance)."
                        )
        except Exception:
            pass

    # Current board snapshot (always present even on move 0 or loaded FEN!)
    if board.is_checkmate():
        winner = color_name(not board.turn)
        headline = f"Checkmate — {winner} wins!"
    elif board.is_stalemate():
        headline = "Stalemate — the game is a draw."
    elif board.is_check():
        headline = f"{color_name(board.turn)} is in check. {_describe_position_standing(curr_eval_cp_white, curr_mate_white)}."
    elif last_move_san and classification:
        mover_str = color_name(mover_color) if mover_color is not None else ""
        verdict_phrase = {
            "brilliant": f"{mover_str}'s {last_move_san} is brilliant!",
            "great": f"{mover_str}'s {last_move_san} is a strong move.",
            "best": f"{mover_str}'s {last_move_san} is the top engine choice.",
            "good": f"{mover_str}'s {last_move_san} is solid.",
            "inaccuracy": f"{mover_str}'s {last_move_san} is an inaccuracy.",
            "mistake": f"{mover_str}'s {last_move_san} is a mistake.",
            "blunder": f"{mover_str}'s {last_move_san} is a major blunder!",
        }[classification["label"]]
        headline = f"{verdict_phrase} {_describe_position_standing(curr_eval_cp_white, curr_mate_white)}."
    else:
        headline = f"{color_name(board.turn)} to move. {_describe_position_standing(curr_eval_cp_white, curr_mate_white)}."

    # Add concise positional snapshot if we have few bullets (e.g. start of game or quiet FEN)
    mat = _material_balance(board)
    if mat != 0:
        ahead = "White" if mat > 0 else "Black"
        bullets.append(f"Material: {ahead} is up +{abs(mat)} pawn-unit{'s' if abs(mat) != 1 else ''}.")

    # Always flag an exposed uncastled king on an active board (even on subsequent moves like 3. d4!)
    if "Exposed king" not in tags and _count_queens_and_minors(board) >= 6:
        for c in (chess.WHITE, chess.BLACK):
            ksq = board.king(c)
            if ksq is None:
                continue
            back_rank = 0 if c == chess.WHITE else 7
            if chess.square_rank(ksq) != back_rank and 2 <= chess.square_file(ksq) <= 5:
                no_castle = not (board.has_kingside_castling_rights(c) or board.has_queenside_castling_rights(c))
                bullets.append(
                    f"{color_name(c)}'s king remains exposed on {chess.square_name(ksq)}"
                    + (" with castling rights already forfeited." if no_castle else ".")
                )

    w_dev = _developed_minors(board, chess.WHITE)
    b_dev = _developed_minors(board, chess.BLACK)
    if abs(w_dev - b_dev) >= 2:
        leader = "White" if w_dev > b_dev else "Black"
        bullets.append(f"Development lead: {leader} has {max(w_dev, b_dev)} minor pieces developed vs {min(w_dev, b_dev)}.")

    if not bullets:
        w_center = sum(1 for sq in CENTER_SQUARES if board.is_attacked_by(chess.WHITE, sq))
        b_center = sum(1 for sq in CENTER_SQUARES if board.is_attacked_by(chess.BLACK, sq))
        bullets.append(
            f"Balanced opening/middlegame tension — White controls {w_center}/4 central squares, Black controls {b_center}/4."
        )

    return {
        "headline": headline,
        "standing": _describe_position_standing(curr_eval_cp_white, curr_mate_white),
        "last_move_san": last_move_san,
        "classification": classification,
        "eval_before": format_eval_white(prev_eval_cp_white) if prev_eval_cp_white is not None else None,
        "eval_after": format_eval_white(curr_eval_cp_white, curr_mate_white),
        "tags": tags[:5],
        "bullets": bullets[:5],
    }


def analyze_candidate_move(
    fen: str,
    move_uci: str,
    pv_ucis: list[str] | None = None,
    cp_mover: float | None = None,
    mate_mover: int | None = None,
) -> dict[str, Any]:
    """Produce Section 2 strategic rationale & tags for a candidate move."""
    board = chess.Board(fen)
    mv = chess.Move.from_uci(move_uci)
    if mv not in board.legal_moves:
        return {
            "uci": move_uci,
            "san": move_uci,
            "goal_tags": [],
            "headline": f"Play {move_uci}.",
            "rationale": "",
            "follow_up_san": [],
            "follow_up_note": "",
        }

    mover = board.turn
    opp = not mover
    mover_str = color_name(mover)
    opp_str = color_name(opp)
    san = board.san(mv)
    piece = board.piece_at(mv.from_square)
    assert piece is not None

    is_capture = board.is_capture(mv)
    captured = (
        chess.Piece(chess.PAWN, opp)
        if board.is_en_passant(mv)
        else board.piece_at(mv.to_square)
    )
    was_castling = board.is_castling(mv)

    # Pre-move state
    mob_before_own = _piece_mobility(board, mover)
    mob_before_opp = _piece_mobility(board, opp)
    own_vuln_before = {
        sq for sq in chess.SQUARES
        if (p := board.piece_at(sq)) and p.color == mover and _is_hanging_or_underdefended(board, sq)[0]
    }
    opp_attacked_before = {
        sq for sq in chess.SQUARES
        if (p := board.piece_at(sq)) and p.color == opp and board.is_attacked_by(mover, sq)
    }
    center_ctrl_before = sum(1 for sq in CENTER_SQUARES if board.is_attacked_by(mover, sq))

    # Apply move
    after = board.copy(stack=False)
    after.push(mv)

    mob_after_own = _piece_mobility(after, mover)
    mob_after_opp = _piece_mobility(after, opp)
    center_ctrl_after = sum(1 for sq in CENTER_SQUARES if after.is_attacked_by(mover, sq))

    goal_tags: list[str] = []
    reasons: list[str] = []

    # 1. Checkmate / Check
    if after.is_checkmate():
        goal_tags.append("Checkmate")
        reasons.append(f"{san} delivers immediate checkmate!")
    elif after.is_check():
        goal_tags.append("Forcing check")
        reasons.append(f"Gives check on {chess.square_name(mv.to_square)}, seizing the initiative and forcing {opp_str} to respond.")

    # 2. Capture / Win Material / Liquidate tension
    if is_capture and captured:
        target_name = f"{PIECE_NAMES[captured.piece_type]} on {chess.square_name(mv.to_square)}"
        was_undefended = not bool(board.attackers(opp, mv.to_square))
        if was_undefended:
            goal_tags.append("Win material")
            reasons.append(f"Immediately wins the undefended {opp_str.lower()} {target_name}.")
        elif mv.to_square in CENTER_SQUARES and piece.piece_type == chess.PAWN and captured.piece_type == chess.PAWN:
            goal_tags.append("Break center")
            reasons.append(
                f"Liquidates the central tension by removing {opp_str}'s {target_name} and breaking up their pawn center."
            )
        elif PIECE_VALUES[captured.piece_type] > PIECE_VALUES[piece.piece_type]:
            goal_tags.append("Win material")
            reasons.append(f"Wins material by capturing {opp_str}'s higher-value {target_name}.")
        else:
            goal_tags.append("Capture / Trade")
            reasons.append(f"Captures {opp_str}'s {target_name} to simplify or gain concrete activity.")

    # 3. Castling / King Safety
    if was_castling:
        goal_tags.append("King safety")
        side_word = "kingside" if board.is_kingside_castling(mv) else "queenside"
        reasons.append(f"Castles {side_word}, securing the king and bringing the rook toward the central files.")

    # 4. Outpost creation
    if piece.piece_type in (chess.KNIGHT, chess.BISHOP) and _is_outpost_square(after, mv.to_square, mover):
        goal_tags.append("Create outpost")
        reasons.append(
            f"Plants the {PIECE_NAMES[piece.piece_type]} on an outpost at {chess.square_name(mv.to_square)} "
            f"where {opp_str}'s pawns cannot easily drive it away."
        )

    # 5. Rescue / Protect threatened friendly piece
    rescued: list[str] = []
    if mv.from_square in own_vuln_before and not _is_hanging_or_underdefended(after, mv.to_square)[0]:
        rescued.append(f"moves the threatened {PIECE_NAMES[piece.piece_type]} from {chess.square_name(mv.from_square)} to safety on {chess.square_name(mv.to_square)}")
    defended_others: list[str] = []
    for sq in own_vuln_before:
        if sq == mv.from_square:
            continue
        p = after.piece_at(sq)
        if p and p.color == mover and not _is_hanging_or_underdefended(after, sq)[0]:
            defended_others.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
    if rescued or defended_others:
        goal_tags.append("Protect piece")
        if rescued:
            reasons.append(rescued[0].capitalize() + ".")
        if defended_others:
            reasons.append(f"Defends {mover_str}'s threatened {' and '.join(defended_others[:2])}.")

    # 6. Attack / Intimidate enemy pieces
    newly_attacked: list[str] = []
    for sq in chess.SQUARES:
        p = after.piece_at(sq)
        if not p or p.color != opp or p.piece_type == chess.KING:
            continue
        if after.is_attacked_by(mover, sq) and sq not in opp_attacked_before:
            # Emphasize attacking pieces of >= pawn value that are vulnerable or major/minor
            vuln, _, _ = _is_hanging_or_underdefended(after, sq)
            if vuln or PIECE_VALUES[p.piece_type] >= 3:
                newly_attacked.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
    if newly_attacked:
        goal_tags.append("Attack / Pressure")
        reasons.append(f"Directly attacks and pressures {opp_str}'s {' and '.join(newly_attacked[:2])}.")

    # 7. Box in / Restrict opponent mobility
    boxed_in: list[str] = []
    for sq in chess.SQUARES:
        p = after.piece_at(sq)
        if not p or p.color != opp or p.piece_type in (chess.PAWN, chess.KING):
            continue
        b_cnt = len(mob_before_opp.get(sq, set()))
        a_cnt = len(mob_after_opp.get(sq, set()))
        if b_cnt >= 3 and b_cnt - a_cnt >= 3:
            boxed_in.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
    if boxed_in:
        goal_tags.append("Box in piece")
        reasons.append(f"Restricts and boxes in {opp_str}'s {' and '.join(boxed_in[:2])}.")

    # 8. Open lanes / Free own pieces
    freed: list[str] = []
    for sq in chess.SQUARES:
        if sq in (mv.from_square, mv.to_square):
            continue
        p = after.piece_at(sq)
        if not p or p.color != mover or p.piece_type in (chess.PAWN, chess.KING):
            continue
        b_cnt = len(mob_before_own.get(sq, set()))
        a_cnt = len(mob_after_own.get(sq, set()))
        if a_cnt - b_cnt >= 3:
            freed.append(f"{PIECE_NAMES[p.piece_type]} on {chess.square_name(sq)}")
    if freed:
        goal_tags.append("Free a lane")
        reasons.append(f"Opens lanes and frees up {mover_str}'s {' and '.join(freed[:2])}.")

    # 9. Gain space / Center control / Keep closed
    if piece.piece_type == chess.PAWN and not is_capture:
        z = zone_name(mv.to_square)
        # Check if pawn locks against opposing pawn directly ahead (closed structure)
        ahead_rank = chess.square_rank(mv.to_square) + (1 if mover == chess.WHITE else -1)
        locks_center = False
        if 0 <= ahead_rank <= 7:
            ahead_sq = chess.square(chess.square_file(mv.to_square), ahead_rank)
            ahead_p = after.piece_at(ahead_sq)
            if ahead_p and ahead_p.color == opp and ahead_p.piece_type == chess.PAWN:
                locks_center = True
        if locks_center:
            goal_tags.append("Clamp / Close")
            reasons.append(f"Gains space in {z} while clamping the pawn structure and keeping enemy lanes closed.")
        else:
            goal_tags.append("Gain space")
            if center_ctrl_after > center_ctrl_before:
                reasons.append(f"Claims space in {z} and increases control over the central squares.")
            else:
                reasons.append(f"Gains space in {z} to support piece activity.")
    elif piece.piece_type in (chess.KNIGHT, chess.BISHOP):
        home_rank = 0 if mover == chess.WHITE else 7
        if chess.square_rank(mv.from_square) == home_rank:
            goal_tags.append("Develop piece")
            reasons.append(
                f"Develops the {PIECE_NAMES[piece.piece_type]} to {chess.square_name(mv.to_square)}, "
                f"contesting {zone_name(mv.to_square)}."
            )
    elif piece.piece_type == chess.ROOK:
        f_idx = chess.square_file(mv.to_square)
        own_pawns_on_file = any(
            (p := after.piece_at(chess.square(f_idx, r))) and p.color == mover and p.piece_type == chess.PAWN
            for r in range(8)
        )
        if not own_pawns_on_file:
            goal_tags.append("Seize open file")
            reasons.append(
                f"Places the rook on the open/semi-open {chess.FILE_NAMES[f_idx]}-file to penetrate into {opp_str}'s camp."
            )

    # 10. Follow-up / Prep Move analysis from Stockfish PV!
    follow_up_san: list[str] = []
    follow_up_note = ""
    if pv_ucis and len(pv_ucis) >= 1:
        sim = board.copy(stack=False)
        for u in pv_ucis[:6]:
            try:
                m = chess.Move.from_uci(u)
                if m in sim.legal_moves:
                    follow_up_san.append(sim.san(m))
                    sim.push(m)
                else:
                    break
            except Exception:
                break
        if len(follow_up_san) >= 3:
            # Move 0 is our move, Move 1 is opponent's best reply, Move 2 is our planned follow-up!
            opp_reply = follow_up_san[1]
            our_next = follow_up_san[2]
            if not goal_tags:
                goal_tags.append("Prep move")
            elif len(goal_tags) < 3 and not is_capture and not after.is_check():
                goal_tags.append("Prep move")
            follow_up_note = (
                f"Prepares follow-up {our_next} after {opp_str}'s best reply {opp_reply} "
                f"(line: {' '.join(follow_up_san[:5])})."
            )
    else:
        follow_up_san = [san]

    if not goal_tags:
        goal_tags.append("Improve position")
    if not reasons:
        reasons.append(
            f"Repositions the {PIECE_NAMES[piece.piece_type]} to {chess.square_name(mv.to_square)} to improve coordination in {zone_name(mv.to_square)}."
        )

    cp_white = (cp_mover if mover == chess.WHITE else -cp_mover) if cp_mover is not None else None
    mate_white = (mate_mover if mover == chess.WHITE else -mate_mover) if mate_mover is not None else None

    return {
        "uci": move_uci,
        "san": san,
        "eval_display": format_eval_white(cp_white, mate_white),
        "cp_mover": cp_mover,
        "mate_mover": mate_mover,
        "goal_tags": goal_tags[:4],
        "headline": reasons[0],
        "rationale": " ".join(reasons[:3]),
        "follow_up_san": follow_up_san,
        "follow_up_note": follow_up_note,
    }


def compare_candidates(
    fen: str,
    candidate_analyses: list[dict[str, Any]],
    queen_parsed: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Produce Section 3: Concrete Move A vs Move B (vs Move C) comparisons."""
    if not candidate_analyses:
        return []

    best = candidate_analyses[0]
    comparisons: list[dict[str, Any]] = []

    for alt in candidate_analyses[1:3]:
        best_cp = best.get("cp_mover")
        alt_cp = alt.get("cp_mover")
        diff_pawns = None
        diff_label = ""
        if best_cp is not None and alt_cp is not None:
            diff_cp = best_cp - alt_cp
            diff_pawns = round(diff_cp / 100.0, 2)
            if diff_cp <= 15:
                diff_label = "virtually equal"
            elif diff_cp <= 50:
                diff_label = f"{diff_pawns:.2f} pawns slightly worse"
            elif diff_cp <= 130:
                diff_label = f"{diff_pawns:.2f} pawns worse"
            else:
                diff_label = f"{diff_pawns:.2f} pawns much worse"

        best_tags = set(best.get("goal_tags", []))
        alt_tags = set(alt.get("goal_tags", []))
        unique_best = [t for t in best.get("goal_tags", []) if t not in alt_tags]
        unique_alt = [t for t in alt.get("goal_tags", []) if t not in best_tags]

        if diff_pawns is not None and diff_pawns <= 0.15:
            verdict = (
                f"{alt['san']} ({alt['eval_display']}) is nearly as strong as {best['san']} ({best['eval_display']}). "
                f"{alt['headline']} Choose {best['san']} if you want to prioritize {', '.join(unique_best[:2]).lower() or 'slightly cleaner activity'}."
            )
        else:
            best_strength = best["headline"].rstrip(".")
            alt_trait = alt["headline"].rstrip(".")
            if "Win material" in best_tags and "Win material" not in alt_tags:
                why = (
                    f"{alt['san']} ({alt['eval_display']}) is playable ({alt_trait[0].lower() + alt_trait[1:]}), "
                    f"but {best['san']} ({best['eval_display']}) is clearly stronger because it {best_strength[0].lower() + best_strength[1:]}."
                )
            elif "Break center" in best_tags and "Break center" not in alt_tags:
                why = (
                    f"{alt['san']} ({alt['eval_display']}) is more passive ({alt_trait[0].lower() + alt_trait[1:]}), "
                    f"whereas {best['san']} ({best['eval_display']}) directly challenges the center ({best_strength[0].lower() + best_strength[1:]})."
                )
            elif "Forcing check" in best_tags and "Forcing check" not in alt_tags:
                why = (
                    f"{alt['san']} ({alt['eval_display']}) gives the opponent time to consolidate, "
                    f"while {best['san']} ({best['eval_display']}) keeps the initiative with check."
                )
            else:
                extra = f" ({', '.join(unique_alt[:2]).lower()})" if unique_alt else ""
                why = (
                    f"{alt['san']} ({alt['eval_display']}) focuses on {alt_trait[0].lower() + alt_trait[1:]}{extra}, "
                    f"but {best['san']} ({best['eval_display']}) is better by {diff_label or 'a concrete margin'}: {best_strength[0].lower() + best_strength[1:]}."
                )
            verdict = why

        # Attach Queen's own sentence about this alternative if Queen discussed it
        queen_note = None
        if queen_parsed and queen_parsed.get("move_mentions"):
            queen_note = queen_parsed["move_mentions"].get(alt["san"])

        comparisons.append({
            "best_san": best["san"],
            "best_eval": best["eval_display"],
            "alt_uci": alt["uci"],
            "alt_san": alt["san"],
            "alt_eval": alt["eval_display"],
            "diff_pawns": diff_pawns,
            "diff_label": diff_label,
            "alt_tags": alt.get("goal_tags", []),
            "summary": verdict,
            "queen_note": queen_note,
        })

    return comparisons


def clean_verbose_queen_prose(text: str) -> str:
    """Convert Queen's verbose Translator.decode_absolute() moves into crisp SAN-like notation.

    Example:
      '1...black pawn e5 takes white pawn d4' -> '1...exd4'
      '2.white knight f3-e5' -> '2.Nf3-e5'
    """
    def repl_cap(m: re.Match) -> str:
        piece = m.group(1).lower()
        src = m.group(2)
        dst = m.group(3)
        if piece == "pawn":
            return f"{src[0]}x{dst}"
        return f"{_PIECE_LETTER[piece]}x{dst}"

    def repl_mv(m: re.Match) -> str:
        piece = m.group(1).lower()
        src = m.group(2)
        dst = m.group(3)
        if piece == "pawn":
            return dst
        if piece == "king" and src == "e1" and dst == "g1":
            return "O-O"
        if piece == "king" and src == "e1" and dst == "c1":
            return "O-O-O"
        if piece == "king" and src == "e8" and dst == "g8":
            return "O-O"
        if piece == "king" and src == "e8" and dst == "c8":
            return "O-O-O"
        return f"{_PIECE_LETTER[piece]}{dst}"

    cleaned = _VERBOSE_CAPTURE_RE.sub(repl_cap, text)
    cleaned = _VERBOSE_MOVE_RE.sub(repl_mv, cleaned)
    cleaned = re.sub(r"\s{2,}", " ", cleaned)
    return cleaned.strip()


def split_chess_sentences(text: str) -> list[str]:
    """Split prose into sentences WITHOUT breaking on chess move numbers like '1.e4' or '2...Ke7'."""
    if not text:
        return []
    # Protect move numbers (e.g. "1. e4", "1.e4", "12...Nf6", "1...") and decimals ("+3.23")
    protected = re.sub(r"(\b\d+)\.(\.\.)?(\s*[a-hKQRBNO])", r"\1<DOT>\2\3", text)
    protected = re.sub(r"(\d)\.(\d)", r"\1<DOT>\2", protected)
    raw_parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9])", protected.strip())
    return [p.replace("<DOT>", ".").strip() for p in raw_parts if p.strip()]


def parse_queen_output(
    explanation: str,
    fen: str,
    best_move_uci: str | None = None,
    critical_line: Any = None,
) -> dict[str, Any]:
    """Parse Queen 4B's native 5-field response into clean, structured insights."""
    fields = {m.group("name"): m.group("body").strip() for m in QUEEN_FIELD_RE.finditer(explanation or "")}
    analysis_raw = fields.get("ANALYSIS") or (explanation or "").strip()
    analysis_clean = clean_verbose_queen_prose(analysis_raw)
    sentences = split_chess_sentences(analysis_clean)

    board = chess.Board(fen)
    best_san = None
    if best_move_uci:
        try:
            mv = chess.Move.from_uci(best_move_uci)
            if mv in board.legal_moves:
                best_san = board.san(mv)
        except Exception:
            pass

    # Convert critical_line (may be dict from eval_policy or list of UCIs) into SAN
    crit_san: list[str] = []
    uci_list: list[str] = []
    if isinstance(critical_line, dict) and isinstance(critical_line.get("legal_steps"), list):
        uci_list = [step["uci"] for step in critical_line["legal_steps"] if step.get("uci")]
    elif isinstance(critical_line, list):
        for item in critical_line:
            if isinstance(item, str) and len(item) >= 4:
                uci_list.append(item)
            elif isinstance(item, dict) and item.get("uci"):
                uci_list.append(item["uci"])

    sim = board.copy(stack=False)
    for u in uci_list[:8]:
        try:
            mv = chess.Move.from_uci(u)
            if mv in sim.legal_moves:
                crit_san.append(sim.san(mv))
                sim.push(mv)
            else:
                break
        except Exception:
            break

    # Extract concise sentences mentioning specific legal SAN moves
    legal_sans = [board.san(m) for m in board.legal_moves]
    move_mentions: dict[str, str] = {}
    for san in legal_sans:
        base_san = san.rstrip("+#")
        pat = re.compile(rf"(?<![A-Za-z0-9]){re.escape(base_san)}(?![A-Za-z0-9])")
        for s in sentences:
            if pat.search(s) and len(s) >= 25:
                # Skip boilerplate "The root position arises after..."
                if re.match(r"^The root position arises after", s, re.IGNORECASE):
                    continue
                move_mentions[san] = s
                break

    # Pick top 2 non-boilerplate strategic insights from Queen's analysis
    key_insights: list[str] = []
    for s in sentences:
        if re.match(r"^The root position (?:arises after|is a )", s, re.IGNORECASE):
            continue
        if len(s) < 20:
            continue
        key_insights.append(s)
        if len(key_insights) >= 2:
            break
    if not key_insights and sentences:
        key_insights = sentences[:2]

    return {
        "best_move_uci": best_move_uci,
        "best_move_san": best_san,
        "critical_line_san": crit_san,
        "promising_raw": clean_verbose_queen_prose(fields.get("PROMISING_MOVES", "")),
        "evaluation": clean_verbose_queen_prose(fields.get("EVALUATION", "")),
        "analysis_clean": analysis_clean,
        "key_insights": key_insights,
        "move_mentions": move_mentions,
        "truncated": bool(
            analysis_clean
            and analysis_clean[-1] not in ".!?"
            and "BEST_MOVE" not in fields
        ),
    }


def build_coach_report(
    fen: str,
    pvs: list[dict[str, Any]] | None = None,
    prev_fen: str | None = None,
    last_move_uci: str | None = None,
    prev_eval_cp_white: float | None = None,
    curr_eval_cp_white: float | None = None,
    curr_mate_white: int | None = None,
    prev_best_uci: str | None = None,
    second_best_cp_mover: float | None = None,
    queen_raw_response: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Assemble the complete, 3-section grounded coaching report."""
    board = chess.Board(fen)

    # Sort PVs best-first (mover POV descending)
    sorted_pvs = sorted(
        (pvs or []),
        key=lambda item: (
            item.get("cp", -999999) if item.get("mate") is None else (100000 - item["mate"] * 100 if item["mate"] > 0 else -100000 + abs(item["mate"]) * 100)
        ),
        reverse=True,
    )

    if curr_eval_cp_white is None and sorted_pvs:
        top = sorted_pvs[0]
        if top.get("cp") is not None:
            curr_eval_cp_white = top["cp"] if board.turn == chess.WHITE else -top["cp"]
        if top.get("mate") is not None:
            curr_mate_white = top["mate"] if board.turn == chess.WHITE else -top["mate"]

    # Parse Queen's native response if supplied
    queen_parsed = None
    if queen_raw_response:
        queen_parsed = parse_queen_output(
            queen_raw_response.get("explanation") or queen_raw_response.get("text") or "",
            fen=fen,
            best_move_uci=queen_raw_response.get("best_move_uci"),
            critical_line=queen_raw_response.get("critical_line"),
        )

    # 1. Current Game State
    game_state = analyze_game_state(
        fen=fen,
        prev_fen=prev_fen,
        last_move_uci=last_move_uci,
        prev_eval_cp_white=prev_eval_cp_white,
        curr_eval_cp_white=curr_eval_cp_white,
        curr_mate_white=curr_mate_white,
        prev_best_uci=prev_best_uci,
        second_best_cp_mover=second_best_cp_mover,
    )

    # 2. Candidate moves & Best Move Strategic Rationale
    candidates: list[dict[str, Any]] = []
    for pv in sorted_pvs[:3]:
        mv_uci = pv.get("move") or (pv.get("pv", [None])[0] if isinstance(pv.get("pv"), list) else None)
        if not mv_uci:
            continue
        pv_list = pv.get("pv") if isinstance(pv.get("pv"), list) else [mv_uci]
        candidates.append(
            analyze_candidate_move(
                fen=fen,
                move_uci=mv_uci,
                pv_ucis=pv_list,
                cp_mover=pv.get("cp"),
                mate_mover=pv.get("mate"),
            )
        )

    # If no Stockfish PVs provided, fall back to Queen's best move
    if not candidates and queen_parsed and queen_parsed.get("best_move_uci"):
        candidates.append(
            analyze_candidate_move(
                fen=fen,
                move_uci=queen_parsed["best_move_uci"],
                pv_ucis=None,
            )
        )

    best_move = candidates[0] if candidates else None
    if best_move and queen_parsed:
        q_best = queen_parsed.get("best_move_san")
        q_mention = queen_parsed.get("move_mentions", {}).get(best_move["san"])
        best_move["queen_agrees"] = bool(q_best and q_best == best_move["san"])
        best_move["queen_best_san"] = q_best
        best_move["queen_insight"] = q_mention or (
            queen_parsed["key_insights"][0] if queen_parsed.get("key_insights") else None
        )

    # 3. Comparisons between options (+ Played vs Best if player missed a better move)
    comparisons = compare_candidates(fen, candidates, queen_parsed=queen_parsed)

    missed_opportunity = None
    if (
        prev_fen
        and last_move_uci
        and prev_best_uci
        and last_move_uci[:4] != prev_best_uci[:4]
        and game_state["classification"]
        and game_state["classification"]["label"] in ("inaccuracy", "mistake", "blunder")
    ):
        try:
            missed_best = analyze_candidate_move(prev_fen, prev_best_uci)
            missed_opportunity = {
                "played_san": game_state["last_move_san"],
                "best_san": missed_best["san"],
                "best_uci": prev_best_uci,
                "best_tags": missed_best["goal_tags"],
                "why_better": (
                    f"Instead of {game_state['last_move_san']}, {missed_best['san']} was much stronger: "
                    f"{missed_best['rationale']}"
                ),
            }
        except Exception:
            pass

    return {
        "fen": fen,
        "turn": color_name(board.turn),
        "game_state": game_state,
        "best_move": best_move,
        "candidates": candidates,
        "comparisons": comparisons,
        "missed_opportunity": missed_opportunity,
        "queen_analysis": queen_parsed,
        "synthesizer": "grounded-wrapper",
    }


def build_synthesizer_messages(report: dict[str, Any]) -> list[dict[str, str]]:
    """Build a compact, strictly-grounded prompt for an optional Coach Synthesizer LLM
    (e.g., Qwen2.5-3B-Instruct on the Colab GPU or an OpenAI-compatible API).

    The synthesizer polishes the already-verified facts + Queen 4B insights into
    crisp, natural grandmaster coaching without inventing illegal moves.
    """
    system = (
        "You are a concise, elite chess coach wrapping the Queen 4B chess model and Stockfish 19. "
        "Rewrite the verified facts and Queen insights into crisp, engaging, zero-fluff coaching. "
        "NEVER invent moves, pieces, or evaluations not present in the input facts. "
        "Respond ONLY with valid JSON matching this exact schema:\n"
        '{"game_state_summary": "1-2 punchy sentences diagnosing the current state and last move impact", '
        '"best_move_rationale": "2 crisp sentences explaining the core strategic goal and follow-up plan", '
        '"option_comparisons": [{"alt_san": "...", "comparison": "1-2 crisp sentences comparing this option to the best move"}]}'
    )
    compact_input = {
        "turn": report["turn"],
        "game_state": report["game_state"],
        "best_move": report["best_move"],
        "comparisons": [
            {
                "alt_san": c["alt_san"],
                "alt_eval": c["alt_eval"],
                "diff_label": c["diff_label"],
                "summary": c["summary"],
            }
            for c in report["comparisons"]
        ],
        "missed_opportunity": report["missed_opportunity"],
        "queen_gm_insights": (report.get("queen_analysis") or {}).get("key_insights", []),
        "queen_best_move": (report.get("queen_analysis") or {}).get("best_move_san"),
        "queen_critical_line": (report.get("queen_analysis") or {}).get("critical_line_san", []),
    }
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": json.dumps(compact_input, ensure_ascii=False)},
    ]


def merge_synthesizer_json(report: dict[str, Any], raw_llm_text: str, model_name: str) -> dict[str, Any]:
    """Safely merge validated synthesizer LLM JSON into the grounded report."""
    try:
        start = raw_llm_text.find("{")
        end = raw_llm_text.rfind("}")
        if start < 0 or end <= start:
            return report
        data = json.loads(raw_llm_text[start : end + 1])
        if isinstance(data.get("game_state_summary"), str) and len(data["game_state_summary"].strip()) >= 15:
            report["game_state"]["coach_summary"] = data["game_state_summary"].strip()
        if (
            report.get("best_move")
            and isinstance(data.get("best_move_rationale"), str)
            and len(data["best_move_rationale"].strip()) >= 15
        ):
            report["best_move"]["rationale"] = data["best_move_rationale"].strip()
        if isinstance(data.get("option_comparisons"), list):
            by_san = {
                str(item.get("alt_san", "")): str(item.get("comparison", "")).strip()
                for item in data["option_comparisons"]
                if isinstance(item, dict)
            }
            for comp in report.get("comparisons", []):
                if comp["alt_san"] in by_san and len(by_san[comp["alt_san"]]) >= 15:
                    comp["summary"] = by_san[comp["alt_san"]]
        report["synthesizer"] = model_name
    except Exception:
        pass
    return report
