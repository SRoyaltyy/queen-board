import { expectedWinrate } from "../lib/chessCoach";

export function EvalBar({
  cpWhite,
  mateWhite,
}: {
  cpWhite: number | null;
  mateWhite: number | null;
}) {
  const whitePct =
    mateWhite !== null
      ? mateWhite > 0
        ? 100
        : 0
      : cpWhite === null
        ? 50
        : expectedWinrate(cpWhite);

  const label =
    mateWhite !== null
      ? mateWhite > 0
        ? `White M${Math.abs(mateWhite)}`
        : `Black M${Math.abs(mateWhite)}`
      : cpWhite === null
        ? ""
        : cpWhite >= 0
          ? `White +${(cpWhite / 100).toFixed(1)}`
          : `Black +${(-cpWhite / 100).toFixed(1)}`;

  return (
    <div className="eval-bar" aria-label={`Evaluation ${label || "even"}`}>
      <div className="eval-bar-white" style={{ height: `${Math.max(4, Math.min(96, whitePct))}%` }} />
      <span className="eval-bar-label">{label}</span>
    </div>
  );
}
