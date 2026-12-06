export type SideColor = "w" | "b";

export type MoveLabel =
  | "brilliant"
  | "great"
  | "best"
  | "good"
  | "inaccuracy"
  | "mistake"
  | "blunder";

export interface PvLine {
  move: string;
  pv: string[];
  cp: number;
  mate: number | null;
}

export interface EngineAnalysisResult {
  bestMove: string;
  pvs: PvLine[];
  depth: number;
}

export interface NullMoveThreatResult {
  uci: string;
  pv: string[];
  cpOpp: number;
  mateOpp: number | null;
}

export interface ThreatInfo {
  uci: string;
  san: string;
  pv_san: string[];
  cp_swing: number;
  mate_in: number | null;
  summary: string;
}

export interface PvStep {
  ply_offset: number;
  move_label: string;
  uci: string;
  san: string;
  fen_after: string;
  from: string;
  to: string;
  annotation: string;
}

export interface RefutationInfo {
  reply_uci: string;
  reply_san: string;
  reply_reason: string;
  steps: PvStep[];
}

export interface MoveClassification {
  label: MoveLabel;
  tone: string;
  cp_loss: number;
  win_drop: number;
}

export interface GameStateAnalysis {
  headline: string;
  standing: string;
  coach_summary?: string;
  last_move_san: string | null;
  classification: MoveClassification | null;
  eval_before: string | null;
  eval_after: string;
  tags: string[];
  bullets: string[];
  threat?: ThreatInfo | null;
}

export interface CandidateAnalysis {
  uci: string;
  san: string;
  eval_display: string;
  cp_mover: number | null;
  mate_mover: number | null;
  goal_tags: string[];
  headline: string;
  rationale: string;
  follow_up_san: string[];
  follow_up_note: string;
  pv_steps?: PvStep[];
  line_payoff?: string;
  stops_threat?: boolean;
  queen_agrees?: boolean;
  queen_best_san?: string | null;
  queen_insight?: string | null;
}

export interface MoveComparison {
  best_san: string;
  best_eval: string;
  alt_uci: string;
  alt_san: string;
  alt_eval: string;
  diff_pawns: number | null;
  diff_label: string;
  alt_tags: string[];
  summary: string;
  refutation?: RefutationInfo | null;
  queen_note?: string | null;
}

export interface MissedOpportunity {
  played_san: string;
  best_san: string;
  best_uci: string;
  best_tags: string[];
  why_better: string;
}

export interface QueenParsedAnalysis {
  best_move_uci: string | null;
  best_move_san: string | null;
  critical_line_san: string[];
  promising_raw: string;
  evaluation: string;
  analysis_clean: string;
  key_insights: string[];
  move_mentions: Record<string, string>;
  truncated: boolean;
}

export interface CoachReport {
  fen: string;
  turn: "White" | "Black";
  game_state: GameStateAnalysis;
  best_move: CandidateAnalysis | null;
  candidates: CandidateAnalysis[];
  comparisons: MoveComparison[];
  missed_opportunity: MissedOpportunity | null;
  queen_analysis: QueenParsedAnalysis | null;
  synthesizer: string;
  queen_error?: string;
}

export interface ImportedGame {
  id: string;
  pgn: string;
  white: string;
  black: string;
  result: string;
  date: string;
  label: string;
}

export interface BridgeCapabilities {
  ok: boolean;
  hasCoach: boolean;
  synthesizer: string;
  gpu?: string;
  detail: string;
}

export interface CoachApiSettings {
  apiUrl: string;
  apiKey: string;
  model: string;
}
