#!/usr/bin/env python3
"""LoRA fine-tuning script for princeton-nlp/queen_pawn-8 (SmolLM3 + LC0 Flamingo).

Teaches Queen to natively emit structured 3-section coaching:
  GAME_STATE -> BEST_MOVE_PLAN -> OPTION_COMPARISON -> BEST_MOVE -> CRITICAL_LINE

Design:
  - Freezes the LC0 BT5 board encoder (preserves grandmaster board embeddings).
  - Freezes Flamingo xattn.pt cross-attention blocks by default (pass --unfreeze-xattn
    only with >10k examples).
  - Applies LoRA adapters (r=16, alpha=32) to SmolLM3 attention & MLP linear layers.
  - Computes next-token loss ONLY on the assistant response tokens.
  - Optionally merges LoRA weights back into a standalone vLLM-compatible model dir.

Requirements (Colab L4 / A100):
  pip install peft accelerate
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path
from typing import Any

import torch
from torch.utils.data import DataLoader, Dataset


class QueenCoachDataset(Dataset):
    def __init__(self, jsonl_path: Path, tokenizer: Any, max_len: int = 1280, use_pov: bool = True):
        self.rows: list[dict[str, Any]] = []
        with jsonl_path.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    self.rows.append(json.loads(line))
        self.tok = tokenizer
        self.max_len = max_len
        self.target_key = "target_pov" if use_pov else "target_human"

    def __len__(self) -> int:
        return len(self.rows)

    def __getitem__(self, idx: int) -> dict[str, Any]:
        row = self.rows[idx]
        prompt_ids = self.tok.apply_chat_template(
            [{"role": "user", "content": row["prompt"]}],
            tokenize=True,
            add_generation_prompt=True,
            enable_thinking=False,
        )
        if hasattr(prompt_ids, "keys"):
            prompt_ids = prompt_ids["input_ids"]
        if prompt_ids and isinstance(prompt_ids[0], (list, tuple)):
            prompt_ids = prompt_ids[0]
        prompt_ids = list(prompt_ids)

        target_text = row[self.target_key] + self.tok.eos_token
        target_ids = self.tok.encode(target_text, add_special_tokens=False)

        input_ids = (prompt_ids + target_ids)[: self.max_len]
        labels = ([-100] * len(prompt_ids) + target_ids)[: self.max_len]
        return {
            "fen": row["fen"],
            "history": row.get("history", []),
            "input_ids": input_ids,
            "labels": labels,
        }


def make_collate(pad_id: int):
    def collate(batch: list[dict[str, Any]]) -> dict[str, Any]:
        max_l = max(len(x["input_ids"]) for x in batch)
        input_ids = []
        labels = []
        attn_mask = []
        for x in batch:
            pad = max_l - len(x["input_ids"])
            input_ids.append(x["input_ids"] + [pad_id] * pad)
            labels.append(x["labels"] + [-100] * pad)
            attn_mask.append([1] * len(x["input_ids"]) + [0] * pad)
        return {
            "fens": [x["fen"] for x in batch],
            "histories": [x["history"] for x in batch],
            "input_ids": torch.tensor(input_ids, dtype=torch.long),
            "labels": torch.tensor(labels, dtype=torch.long),
            "attention_mask": torch.tensor(attn_mask, dtype=torch.long),
        }

    return collate


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", type=Path, required=True, help="Local princeton-nlp/queen_pawn-8 directory")
    parser.add_argument("--dataset", type=Path, required=True, help="JSONL produced by generate_coaching_dataset.py")
    parser.add_argument("--output-dir", type=Path, required=True, help="Directory to save LoRA adapter")
    parser.add_argument("--merge-out", type=Path, help="Optional: export merged vLLM-ready Queen model dir")
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--batch-size", type=int, default=2)
    parser.add_argument("--grad-accum", type=int, default=8)
    parser.add_argument("--lr", type=float, default=1e-4)
    parser.add_argument("--lora-r", type=int, default=16)
    parser.add_argument("--lora-alpha", type=int, default=32)
    parser.add_argument("--max-len", type=int, default=1280)
    parser.add_argument("--unfreeze-xattn", action="store_true", help="Also train Flamingo cross-attention blocks")
    args = parser.parse_args()

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise SystemExit("BF16-capable NVIDIA GPU (L4/A100/H100) is required.")

    sys.path.insert(0, str(args.model_dir.resolve()))
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer

    from models.encoder import Lc0Bt4HFModel
    from utils.lc0_planes import encode_fen_batch
    from utils.utils import encode_planes, turn_tensor

    device = torch.device("cuda")
    dtype = torch.bfloat16

    print(f"[1/4] Loading tokenizer & frozen LC0 BT5 encoder from {args.model_dir}...")
    tokenizer = AutoTokenizer.from_pretrained(str(args.model_dir))
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token_id = tokenizer.eos_token_id

    encoder = Lc0Bt4HFModel.from_pretrained(args.model_dir / "lc0", local_files_only=True)
    encoder.to(device=device, dtype=dtype).eval()
    for p in encoder.parameters():
        p.requires_grad_(False)

    print("[2/4] Loading SmolLM3 decoder + attaching LoRA adapters...")
    base_lm = AutoModelForCausalLM.from_pretrained(
        str(args.model_dir),
        torch_dtype=dtype,
        device_map={"": 0},
    )
    base_lm.gradient_checkpointing_enable()

    # Load Flamingo cross-attention state so board conditioning stays active during forward passes
    xattn_path = args.model_dir / "xattn.pt"
    if not xattn_path.exists():
        raise FileNotFoundError(f"Expected {xattn_path} in {args.model_dir}")

    # Attach Flamingo cross-attention module via Queen's bundled flamingo module when available
    flamingo_wrapped = False
    try:
        from models.flamingo import ChessFlamingoModel  # type: ignore

        model = ChessFlamingoModel.from_pretrained_components(base_lm, xattn_path)
        flamingo_wrapped = True
        if not args.unfreeze_xattn:
            for name, p in model.named_parameters():
                if "xattn" in name or "cross" in name:
                    p.requires_grad_(False)
    except Exception:
        print(
            "[warn] Direct ChessFlamingoModel training hook not exposed in inference-only package; "
            "clone https://github.com/queen-project/queen and place its models/flamingo.py on PYTHONPATH "
            "for full board-conditioned gradient flow. Falling back to decoder-only LoRA dry-run."
        )
        model = base_lm

    lora_cfg = LoraConfig(
        r=args.lora_r,
        lora_alpha=args.lora_alpha,
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
    )
    model = get_peft_model(model, lora_cfg)
    model.print_trainable_parameters()

    print(f"[3/4] Loading dataset {args.dataset}...")
    ds = QueenCoachDataset(args.dataset, tokenizer, max_len=args.max_len, use_pov=True)
    loader = DataLoader(
        ds,
        batch_size=args.batch_size,
        shuffle=True,
        collate_fn=make_collate(tokenizer.pad_token_id),
    )

    optimizer = torch.optim.AdamW(
        [p for p in model.parameters() if p.requires_grad],
        lr=args.lr,
        weight_decay=0.01,
    )

    print(f"[4/4] Training for {args.epochs} epochs ({len(ds)} examples)...")
    model.train()
    step = 0
    for epoch in range(args.epochs):
        running_loss = 0.0
        optimizer.zero_grad()
        for idx, batch in enumerate(loader, 1):
            input_ids = batch["input_ids"].to(device)
            labels = batch["labels"].to(device)
            attention_mask = batch["attention_mask"].to(device)

            with torch.no_grad():
                planes = encode_fen_batch(batch["fens"], batch["histories"]).to(device)
                board_embeds = encode_planes(
                    encoder, planes, dtype, pov=True, turn=turn_tensor(batch["fens"])
                )

            if flamingo_wrapped:
                out = model(
                    input_ids=input_ids,
                    attention_mask=attention_mask,
                    labels=labels,
                    board_embeds=board_embeds,
                )
            else:
                out = model(input_ids=input_ids, attention_mask=attention_mask, labels=labels)

            loss = out.loss / args.grad_accum
            loss.backward()
            running_loss += out.loss.item()

            if idx % args.grad_accum == 0 or idx == len(loader):
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimizer.step()
                optimizer.zero_grad()
                step += 1
                if step % 10 == 0 or idx == len(loader):
                    print(f"  epoch {epoch + 1} step {step} | avg loss {running_loss / idx:.4f}", flush=True)

    args.output_dir.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(str(args.output_dir))
    tokenizer.save_pretrained(str(args.output_dir))
    print(f"Saved LoRA adapter to {args.output_dir}")

    if args.merge_out:
        print(f"Merging LoRA into standalone Queen model dir: {args.merge_out}")
        args.merge_out.mkdir(parents=True, exist_ok=True)
        merged = model.merge_and_unload()
        merged.save_pretrained(str(args.merge_out), safe_serialization=True)
        tokenizer.save_pretrained(str(args.merge_out))
        for item in ["xattn.pt", "lc0", "models", "utils", "infer.py", "inference_config.json", "requirements-inference.txt"]:
            src = args.model_dir / item
            dst = args.merge_out / item
            if src.is_dir():
                if dst.exists():
                    shutil.rmtree(dst)
                shutil.copytree(src, dst)
            elif src.is_file():
                shutil.copy2(src, dst)
        print("Merged Queen model ready for bridge.py / queen_bridge_colab.ipynb!")


if __name__ == "__main__":
    main()
