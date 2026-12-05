import { describe, expect, it } from "vitest";
import { Chess } from "chess.js";
import {
  analyzeCandidateMove,
  buildLocalCoachReport,
  cleanVerboseQueenProse,
  parseQueenOutput,
  splitChessSentences,
} from "./chessCoach";

describe("chessCoach TypeScript engine", () => {
  it("diagnoses 1.e4 e5 2.Nf3 Ke7 as a blunder with castling loss, exposed king, blocked Q+B, and hanging e5", () => {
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
        { move: "f3e5", cp: 330, mate: null, pv: ["f3e5", "d8e8", "d2d4", "d7d6", "e5f3"] },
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
    expect(report.best_move?.follow_up_note).toContain("d4");

    expect(report.comparisons).toHaveLength(2);
    expect(report.comparisons[0].alt_san).toBe("d4");
    expect(report.comparisons[1].alt_san).toBe("Bc4");

    expect(report.missed_opportunity?.best_san).toBe("Nc6");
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
