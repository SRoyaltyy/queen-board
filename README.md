# Queen Board — Grounded Chess Coach + Queen 4B (`princeton-nlp/queen_pawn-8`)

Static GitHub Pages chess board (`https://sroyaltyy.github.io/queen-board/`) powered by **Stockfish 19 WASM** in the browser, a **grounded 3-section coaching wrapper**, and **Queen 4B** (`princeton-nlp/queen_pawn-8`) running on a Colab or local GPU bridge.

## What Changed: Why Queen's Old Commentary Was Bad & How This Fixes It

`princeton-nlp/queen_pawn-8` is a fine-tuned SmolLM3-3B + LC0 BT5 Flamingo model trained exclusively on one prompt (`"Analyze the position carefully and find the best move for player."`) outputting 5 structured POV-token fields (`ANALYSIS`, `BEST_MOVE`, `CRITICAL_LINE`, `PROMISING_MOVES`, `EVALUATION`).

Previously, the site sent custom `SUMMARY: / DETAIL:` prompts capped at `96–130` tokens (3 separate calls per position!) and omitted `history` FENs. Queen ignored the custom tags, hallucinated fake openings, truncated mid-sentence, and flooded the Colab GPU queue.

### New 3-Section Grounded Coaching Architecture

1. **Current Game State (Since Last Move)** — Deterministic `chess.js` / `python-chess` + Stockfish MultiPV delta engine catches exact move consequences immediately (0 ms): forfeited castling rights, exposed king squares (e.g., `2…Ke7`), self-blocked friendly pieces (`Qd8` & `Bf8`), hanging targets (`e5` pawn), zero-compensation blunders, eval swing, and missed better moves.
2. **Best Move & Strategic Plan** — Strategic concept tags (`Win material`, `Break center`, `Gain space`, `Create outpost`, `Free a lane`, `Attack / Pressure`, `Box in piece`, `Protect piece`, `Clamp / Close`, `King safety`, `Prep move`) + concrete follow-up PV line + **single full-length native Queen 4B GM pass** (with real game `history`, `max_tokens=1024`, zero prompt poisoning, cleaned SAN notation).
3. **Comparing the Options** — Side-by-side comparison of Top-3 candidate moves (`#1` vs `#2` vs `#3`), with exact eval gaps, hover-to-preview board arrows, and why Option A beats Option B.

## Repository Layout

- `index.html`, `assets/`, `pieces/`, `coach/`, `stockfish-lite.*` — Static GitHub Pages build (`main` / root).
- `app/` — Full React + TypeScript + Vite source (`npm run build:pages` rebuilds root `index.html` + `assets/`).
- `chess_coach.py` — Shared Python ground-truth chess coaching wrapper & Queen 4B output parser/SAN cleaner.
- `queen_bridge_colab.ipynb` — One-click Colab GPU notebook (L4 / A100) serving `/query` + `/coach` + optional on-GPU `Qwen2.5-3B-Instruct` Coach Synthesizer (or external OpenAI-compatible API).
- `bridge.py` — Local GPU bridge with `/query`, `/analyze`, and `/coach`.
- `finetune_queen/` — Complete guide + dataset generator + LoRA training script for fine-tuning `princeton-nlp/queen_pawn-8` directly on the 3-section coaching format.
- `tests/` — Pytest suite for `chess_coach.py`.

## Development & Deployment

```bash
# 1. Run Python coaching tests
pytest -v tests/

# 2. Run frontend tests & rebuild GitHub Pages root bundle
cd app
npm install
npm test
npm run build:pages
```

Push `main` to GitHub — GitHub Pages (`main` / root) deploys automatically.

## Running the Bridge

### Colab GPU (Recommended)
Open `queen_bridge_colab.ipynb` in Google Colab, select **L4** or **A100**, and run **Runtime → Run all**. The board auto-discovers the bridge via its ntfy relay.

### Local GPU Box
```bash
python3 bridge.py --model-dir ~/queen_pawn-8 --port 8787
cloudflared tunnel --url http://127.0.0.1:8787
```

Optional external Coach Synthesizer LLM (0 extra GPU VRAM):
```bash
export COACH_LLM_API_URL="https://api.openai.com/v1/chat/completions"
export COACH_LLM_API_KEY="sk-..."
export COACH_LLM_MODEL="gpt-4o-mini"
```
