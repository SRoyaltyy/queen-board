"""Unit tests for chess_coach.py covering the user's Ke7 scenario and core motifs."""
import chess
import pytest

from chess_coach import (
    analyze_candidate_move,
    analyze_game_state,
    build_coach_report,
    clean_verbose_queen_prose,
    parse_queen_output,
    split_chess_sentences,
)


def test_ke7_blunder_full_diagnosis():
    """User's exact scenario: 1. e4 e5 2. Nf3 Ke7 — must detect Blunder, castling loss,
    king exposure on e7, blocking Queen (d8) and Bishop (f8), hanging e5 pawn, and no purpose."""
    b = chess.Board()
    for san in ["e4", "e5", "Nf3"]:
        b.push_san(san)
    prev_fen = b.fen()
    b.push_san("Ke7")
    curr_fen = b.fen()

    report = build_coach_report(
        fen=curr_fen,
        prev_fen=prev_fen,
        last_move_uci="e8e7",
        prev_eval_cp_white=26,
        curr_eval_cp_white=330,
        prev_best_uci="b8c6",
        pvs=[
            {"move": "f3e5", "cp": 330, "mate": None, "pv": ["f3e5", "d8e8", "d2d4", "d7d6", "e5f3"]},
            {"move": "d2d4", "cp": 233, "mate": None, "pv": ["d2d4", "e5d4", "f3d4", "d7d6"]},
            {"move": "f1c4", "cp": 204, "mate": None, "pv": ["f1c4", "b8c6", "b1c3", "g8f6"]},
        ],
    )

    gs = report["game_state"]
    assert gs["classification"]["label"] == "blunder"
    assert gs["last_move_san"] == "Ke7"
    joined = " ".join(gs["bullets"]).lower()
    assert "forfeited all castling rights" in joined
    assert "exposed" in joined and "e7" in joined
    assert "queen on d8" in joined
    assert "bishop on f8" in joined
    assert "pawn on e5" in joined
    assert "no offensive or defensive purpose" in joined

    bm = report["best_move"]
    assert bm["san"] == "Nxe5"
    assert "Win material" in bm["goal_tags"]
    assert "e5" in bm["rationale"]
    assert "d4" in bm["follow_up_note"]

    comps = report["comparisons"]
    assert len(comps) == 2
    assert comps[0]["alt_san"] == "d4"
    assert comps[1]["alt_san"] == "Bc4"
    assert "Nxe5" in comps[0]["summary"] and "d4" in comps[0]["summary"]

    # Missed opportunity should explain why Nc6 was better than Ke7
    assert report["missed_opportunity"] is not None
    assert report["missed_opportunity"]["best_san"] == "Nc6"


def test_after_3_d4_screenshot_position():
    """User's screenshot position: 1. e4 e5 2. Nf3 Ke7 3. d4 (Black to move).
    Must compare exd4 vs d6 vs Ke8 cleanly and parse Queen's native response."""
    b = chess.Board()
    for san in ["e4", "e5", "Nf3", "Ke7", "d4"]:
        b.push_san(san)
    fen = b.fen()

    queen_mock = {
        "explanation": (
            "ANALYSIS: The root position is a sharp central confrontation. "
            "White holds a strong pawn duo on d4 and e4 with the white knight developed to f3, "
            "while Black's king remains uncastled on e7 blocking the dark-squared bishop on f8. "
            "The best move is 1...black pawn e5 takes white pawn d4, breaking up White's pawn center "
            "and forcing white knight f3-d4. Playing 1...black pawn d7-d6 is too passive and lets White dominate the center.\n"
            "BEST_MOVE: black pawn e5 takes white pawn d4\n"
            "CRITICAL_LINE: black pawn e5 takes white pawn d4 white knight f3-d4\n"
            "PROMISING_MOVES: black pawn e5 takes white pawn d4, black pawn d7-d6, black king e7-e8\n"
            "EVALUATION: White is clearly better (+2.48)."
        ),
        "best_move_uci": "e5d4",
        "critical_line": {"legal_steps": [{"uci": "e5d4"}, {"uci": "f3d4"}, {"uci": "d7d6"}]},
    }

    report = build_coach_report(
        fen=fen,
        pvs=[
            {"move": "e5d4", "cp": -248, "mate": None, "pv": ["e5d4", "f3d4", "d7d6", "b1c3"]},
            {"move": "d7d6", "cp": -283, "mate": None, "pv": ["d7d6", "d4e5", "d6e5", "d1d8"]},
            {"move": "e7e8", "cp": -344, "mate": None, "pv": ["e7e8", "f3e5", "d7d6", "e5f3"]},
        ],
        queen_raw_response=queen_mock,
    )

    assert report["best_move"]["san"] == "exd4"
    assert report["best_move"]["queen_agrees"] is True
    assert "Break center" in report["best_move"]["goal_tags"]
    assert report["queen_analysis"]["best_move_san"] == "exd4"
    assert report["queen_analysis"]["critical_line_san"] == ["exd4", "Nxd4", "d6"]
    assert "exd4" in report["queen_analysis"]["analysis_clean"]
    assert "black pawn e5 takes white pawn d4" not in report["queen_analysis"]["analysis_clean"]
    assert len(report["comparisons"]) == 2
    assert report["comparisons"][0]["alt_san"] == "d6"
    assert report["comparisons"][1]["alt_san"] == "Ke8"


def test_sentence_splitter_does_not_break_on_move_numbers():
    text = "The root position arises after 1.e4 e5 2.Nf3 Ke7. White now has a +3.30 edge. Playing 3.Nxe5 wins immediately."
    sents = split_chess_sentences(text)
    assert len(sents) == 3
    assert sents[0].startswith("The root position arises after 1.e4 e5 2.Nf3 Ke7.")
    assert "+3.30" in sents[1]


def test_clean_verbose_queen_prose():
    raw = "1...black pawn e5 takes white pawn d4 and 2.white knight f3-d4 with white king e1-g1."
    cleaned = clean_verbose_queen_prose(raw)
    assert "exd4" in cleaned
    assert "Nd4" in cleaned
    assert "O-O" in cleaned


def test_outpost_and_free_lane_detection():
    # White knight landing on d5 supported by c4/e4 pawns with no Black c/e pawns
    fen = "r2q1rk1/pp3ppp/3b1n2/3p4/2P1P3/2N5/PP3PPP/R1BQ1RK1 w - - 0 12"
    # Move Nc3->d5 captures pawn? Let's place empty d5 so it's a clean outpost
    fen_outpost = "r2q1rk1/pp3ppp/3b1n2/8/2P1P3/2N5/PP3PPP/R1BQ1RK1 w - - 0 12"
    res = analyze_candidate_move(fen_outpost, "c3d5")
    assert "Create outpost" in res["goal_tags"]

    # Opening move 1. e4 should detect Gain space + Free a lane (Qd1 & Bf1)
    start_res = analyze_candidate_move(chess.STARTING_FEN, "e2e4")
    assert "Gain space" in start_res["goal_tags"]
    assert "Free a lane" in start_res["goal_tags"]
