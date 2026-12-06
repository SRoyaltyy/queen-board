import { describe, expect, it } from "vitest";
import { Chess } from "chess.js";
import {
  analyzeCandidateMove,
  buildLocalCoachReport,
  cleanVerboseQueenProse,
  parseQueenOutput,
  splitChessSentences,
} from "./chessCoach";
import { buildThreatInfo, deconstructPvLine, moveNeutralizesThreat } from "./tactics";

describe("chessCoach TypeScript engine", () => {
  it("diagnoses 1.e4 e5 2.Nf3 Ke7 as a blunder with castling loss, exposed king, blocked Q+B, hanging e5, and causal PV + refutation", () => {
    const g = new Chess();
    g.move("e4");
    g.move("e5");
    g.move("Nf3");
    const prevFen = g.fen();
    g.move("Ke7");
    const currFen = g.fen();

    const report = buildLocalCoachReport({
      fen: currFen,
      prevFen,
      lastMoveUci: "e8e7",
      prevEvalCpWhite: 26,
      currEvalCpWhite: 330,
      prevBestUci: "b8c6",
      pvs: [
        { move: "f3e5", cp: 330, mate: null, pv: ["f3e5", "b8c6", "e5c6", "d7c6", "d2d4"] },
        { move: "d2d4", cp: 233, mate: null, pv: ["d2d4", "e5d4", "f3d4", "d7d6"] },
        { move: "f1c4", cp: 204, mate: null, pv: ["f1c4", "b8c6", "b1c3", "g8f6"] },
      ],
    });

    expect(report.game_state.classification?.label).toBe("blunder");
    expect(report.game_state.tags).toContain("Lost castling");
    expect(report.game_state.tags).toContain("Exposed king");
    expect(report.game_state.tags).toContain("Blocks own pieces");
    expect(report.game_state.tags).toContain("Hanging target");

    const bullets = report.game_state.bullets.join(" ").toLowerCase();
    expect(bullets).toContain("queen on d8");
    expect(bullets).toContain("bishop on f8");
    expect(bullets).toContain("pawn on e5");
    expect(bullets).toContain("no offensive or defensive purpose");

    expect(report.best_move?.san).toBe("Nxe5");
    expect(report.best_move?.goal_tags).toContain("Win material");
    expect(report.best_move?.pv_steps?.length).toBe(5);
    expect(report.best_move?.pv_steps?.[0].move_label).toBe("3. Nxe5");
    expect(report.best_move?.line_payoff).toContain("+1 pawn");
    expect(report.best_move?.line_payoff).toContain("doubled pawns");

    expect(report.comparisons).toHaveLength(2);
    expect(report.comparisons[0].alt_san).toBe("d4");
    expect(report.comparisons[0].refutation?.reply_san).toBe("exd4");
    expect(report.comparisons[0].summary).toContain("exd4");
    expect(report.comparisons[1].alt_san).toBe("Bc4");

    expect(report.missed_opportunity?.best_san).toBe("Nc6");
  });

  it("detects Knight Fork, Bishop Pin, and Null-Move Threat + Prophylaxis", () => {
    // 1) Knight fork on c7 attacking Black king on e8 and rook on a8
    const forkFen = "r3k2r/ppp2ppp/8/1N6/8/8/PPP2PPP/R3K2R w KQkq - 0 10";
    const forkRes = analyzeCandidateMove(forkFen, "b5c7");
    expect(forkRes.goal_tags).toContain("Fork");
    expect(forkRes.rationale.toLowerCase()).toContain("king on e8");
    expect(forkRes.rationale.toLowerCase()).toContain("rook on a8");

    // 2) Bishop pin: Bg5 pinning Black knight on f6 to queen on d8 (after ...e6 opens the d8-h4 diagonal)
    const pinFen = "rnbqkb1r/ppp2ppp/4pn2/3p4/2PP4/2N5/PP2PPPP/R1BQKBNR w KQkq - 0 4";
    const pinRes = analyzeCandidateMove(pinFen, "c1g5");
    expect(pinRes.goal_tags).toContain("Pin");
    expect(pinRes.rationale.toLowerCase()).toContain("knight on f6");
    expect(pinRes.rationale.toLowerCase()).toContain("queen on d8");

    // 3) Null-move threat & prophylaxis: after 1.e4 e5 2.Nf3, White threatens Nxe5; Black's Nc6 neutralizes it!
    const g = new Chess();
    g.move("e4");
    g.move("e5");
    g.move("Nf3");
    const threat = buildThreatInfo(g.fen(), -25, {
      uci: "f3e5",
      pv: ["f3e5", "d8e7"],
      cpOpp: 140,
      mateOpp: null,
    });
    expect(threat).not.toBeNull();
    expect(threat?.san).toBe("Nxe5");
    expect(moveNeutralizesThreat(g.fen(), "b8c6", threat)).toBe(true);

    const nc6 = analyzeCandidateMove(g.fen(), "b8c6", ["b8c6"], -25, null, threat);
    expect(nc6.goal_tags).toContain("Stops threat");
    expect(nc6.stops_threat).toBe(true);
  });

  it("detects square vacation for a subsequent piece maneuver in PV deconstruction", () => {
    // White plays Re1 vacating f1 for Nd2-f1!
    const fen = "r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2PP1N2/PP1N1PPP/R1BQR1K1 w - - 0 8";
    // Start with rook on f1 instead so f1e1 vacates f1 for d2f1!
    const fenRf1 = "r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2PP1N2/PP1N1PPP/R1BQ1RK1 w - - 0 8";
    const { steps } = deconstructPvLine(fenRf1, ["f1e1", "a7a6", "d2f1"]);
    expect(steps[0].san).toBe("Re1");
    expect(steps[0].annotation.toLowerCase()).toContain("vacates f1");
    expect(steps[0].annotation).toContain("Nf1");
  });

  it("cleans Queen verbose Translator prose and never splits sentences on move numbers like 1.", () => {
    const raw =
      "ANALYSIS: The root position arises after 1.e4 e5 2.Nf3 Ke7 3.d4. " +
      "The best move is 1...black pawn e5 takes white pawn d4, breaking up White's center and forcing white knight f3-d4.\n" +
      "BEST_MOVE: black pawn e5 takes white pawn d4\n" +
      "EVALUATION: White is clearly better (+2.48).";
    const g = new Chess();
    ["e4", "e5", "Nf3", "Ke7", "d4"].forEach((m) => g.move(m));

    const parsed = parseQueenOutput(raw, g.fen(), "e5d4", {
      legal_steps: [{ uci: "e5d4" }, { uci: "f3d4" }, { uci: "d7d6" }],
    });

    expect(parsed.best_move_san).toBe("exd4");
    expect(parsed.critical_line_san).toEqual(["exd4", "Nxd4", "d6"]);
    expect(parsed.analysis_clean).toContain("exd4");
    expect(parsed.analysis_clean).toContain("Nd4");
    expect(parsed.key_insights[0]).not.toBe("The root position arises after 1.");

    const sents = splitChessSentences("The root position arises after 1.e4 e5. White leads by +3.30.");
    expect(sents).toHaveLength(2);
    expect(cleanVerboseQueenProse("white king e1-g1")).toBe("O-O");
  });

  it("detects outposts and lane freeing", () => {
    const outpostFen = "r2q1rk1/pp3ppp/3b1n2/8/2P1P3/2N5/PP3PPP/R1BQ1RK1 w - - 0 12";
    const res = analyzeCandidateMove(outpostFen, "c3d5");
    expect(res.goal_tags).toContain("Create outpost");

    const e4 = analyzeCandidateMove(new Chess().fen(), "e2e4");
    expect(e4.goal_tags).toContain("Gain space");
    expect(e4.goal_tags).toContain("Free a lane");
  });
});
