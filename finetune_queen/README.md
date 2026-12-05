# Prompting vs. Wrapping vs. Fine-Tuning Queen (`princeton-nlp/queen_pawn-8`)

This directory explains **why direct custom prompting fails on Queen**, how the **Grounded Coaching Wrapper** solves it immediately, and provides a complete **LoRA Fine-Tuning Kit** if you want to retrain `queen_pawn-8` itself to natively output the 3-section coaching format.

---

## 1. Why Direct Prompting Fails on `queen_pawn-8`

`princeton-nlp/queen_pawn-8` combines:
- **Board encoder**: Leela Chess Zero (`BT5-1024x15x32h-rpe-swa-3700000`)
- **Bridge**: 16 Flamingo cross-attention blocks (`xattn.pt`) injecting board embeddings into SmolLM3
- **Decoder**: `SmolLM3-3B` fine-tuned across **8 rounds of iterative self-distillation** on a **single fixed prompt**:
  ```text
  Analyze the position carefully and find the best move for player.
  ```
  always producing **5 fixed POV-tokenized sections**:
  `ANALYSIS:` → `BEST_MOVE:` → `CRITICAL_LINE:` → `PROMISING_MOVES:` → `EVALUATION:`

Because of that single-prompt specialization:
1. **Custom formatting prompts (`SUMMARY: ... DETAIL: ...`) are ignored** — the decoder has forgotten general instruction-following and still emits `ANALYSIS: The root position is...`.
2. **Injecting move text into the prompt poisons the decoder** — e.g., passing `"one of the top moves is d6"` caused Queen to hallucinate `1.e4 d6 2.d3` on a `1.e4 e5 2.Nf3 Ke7 3.d4` board.
3. **Short token caps (`max_tokens=96–130`) truncate Queen mid-sentence** before it ever reaches `BEST_MOVE`, `CRITICAL_LINE`, or candidate comparisons (Queen's native completion is typically 500–850 tokens).
4. **Omitting `history` (prior FENs)** deprives the LC0 encoder of its 8-ply history planes.

---

## 2. Three Approaches Compared

| Approach | Quality & Accuracy | Hallucination Risk | Colab L4 Latency | Setup Effort |
| :--- | :--- | :--- | :--- | :--- |
| **Direct custom prompting** (old site) | Poor — truncated wall of text, misses `2...Ke7` consequences | High (fake openings) | Slow (3× flooded calls) | Already broken |
| **Grounded Wrapper + Native Queen + Optional Synthesizer** *(implemented now)* | **Excellent** — instant verified game state, strategic rationale, & option comparisons + full native Queen 4B GM insights | **Zero** on board facts (`chess.js`/`python-chess` + Stockfish MultiPV) | **0 ms** instant + 1 background Queen pass | **Zero** — ready now |
| **LoRA Fine-Tuning `queen_pawn-8`** *(kit below)* | Very strong single-pass model natively speaking 3-section format | Low if trained on verified Stockfish + `chess_coach.py` data | Fast (1 forward pass, ~300 tokens) | ~1–2 hrs on Colab A100 |

---

## 3. When & How to LoRA Fine-Tune `queen_pawn-8`

If you want Queen itself to natively emit structured 3-section coaching in a single forward pass (without needing a second synthesizer model like `Qwen2.5-3B-Instruct`), follow this two-step pipeline:

### Step A — Generate a Verified 3-Section Coaching Dataset

`generate_coaching_dataset.py` replays PGN games, runs `chess_coach.py` (exact castling loss, exposed king, blocked pieces, hanging targets, space/outposts/open lanes, MultiPV option comparisons), optionally polishes prose with a teacher LLM, and encodes every move/square into **Queen's native POV token vocabulary** so the decoder stays aligned with `xattn.pt`:

```bash
# Quick test with built-in sample games (including 1.e4 e5 2.Nf3 Ke7):
python3 finetune_queen/generate_coaching_dataset.py \
  --output finetune_queen/data/coach_train.jsonl \
  --use-demos

# Scale up using a real PGN database + local Stockfish binary:
python3 finetune_queen/generate_coaching_dataset.py \
  --pgn path/to/lichess_games.pgn \
  --stockfish /usr/games/stockfish \
  --max-positions 5000 \
  --output finetune_queen/data/coach_train.jsonl
```

Optional teacher polishing (rewrites the verified facts into varied GM prose while preserving all factual bullets):
```bash
export COACH_LLM_API_URL="https://api.openai.com/v1/chat/completions"
export COACH_LLM_API_KEY="sk-..."
export COACH_LLM_MODEL="gpt-4o-mini"
python3 finetune_queen/generate_coaching_dataset.py \
  --pgn games.pgn --stockfish /usr/games/stockfish --polish-with-llm \
  --output finetune_queen/data/coach_train_polished.jsonl
```

### Step B — Train LoRA Adapters on `princeton-nlp/queen_pawn-8`

Run on a Colab **A100 (40GB/80GB)** or **L4 (24GB with gradient checkpointing)**:

```bash
pip install peft bitsandbytes datasets accelerate
python3 finetune_queen/train_queen_lora.py \
  --model-dir /content/queen \
  --dataset finetune_queen/data/coach_train.jsonl \
  --output-dir /content/queen_coach_lora \
  --epochs 2 \
  --batch-size 2 \
  --grad-accum 8 \
  --lr 1e-4 \
  --merge-out /content/queen_coach_merged
```

**Architecture notes:**
- **LC0 BT5 encoder is frozen** — preserves 3700-step chess representations.
- **Flamingo `xattn.pt` cross-attention layers are frozen by default** (`--unfreeze-xattn` optional) — prevents catastrophic forgetting of board-to-language grounding when fine-tuning on smaller datasets (< 10k examples).
- **LoRA (`r=16, alpha=32`)** is applied only to SmolLM3's attention and MLP projections (`q_proj, k_proj, v_proj, o_proj, gate_proj, up_proj, down_proj`).
- Loss is computed **only on the assistant response tokens** (prompt tokens masked with `-100`).
- Passing `--merge-out /content/queen_coach_merged` merges the LoRA weights back into SmolLM3 and copies `xattn.pt`, `lc0/`, `models/`, and `utils/` so the resulting folder drops straight into `bridge.py` or `queen_bridge_colab.ipynb`!
