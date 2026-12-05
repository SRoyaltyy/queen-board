#!/usr/bin/env python3
"""Local bridge so the GitHub Pages dashboard can call Queen PAWN-8 + structured coaching.

Pages is static and HTTPS. This process must run on the GPU box, and the
public URL you paste into the dashboard must be HTTPS (Cloudflare tunnel
or similar). CPU inference is not supported by Queen itself, though /coach
can still return grounded Stockfish + python-chess coaching if Queen is absent.

  python bridge.py --model-dir ~/queen_pawn-8 --port 8787

Optional Coach Synthesizer (OpenAI-compatible API):
  export COACH_LLM_API_URL="https://api.openai.com/v1/chat/completions"
  export COACH_LLM_API_KEY="sk-..."
  export COACH_LLM_MODEL="gpt-4o-mini"
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import tempfile
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from chess_coach import (
    build_coach_report,
    build_synthesizer_messages,
    merge_synthesizer_json,
    parse_queen_output,
)

MODEL_DIR = Path(os.environ.get("QUEEN_MODEL_DIR", "queen_pawn-8"))
PYTHON = os.environ.get("QUEEN_PYTHON", "")
GPU_MEM = os.environ.get("QUEEN_GPU_MEM", "0.72")
DTYPE = os.environ.get("QUEEN_DTYPE", "bfloat16")

COACH_LLM_API_URL = os.environ.get("COACH_LLM_API_URL", "").strip()
COACH_LLM_API_KEY = os.environ.get("COACH_LLM_API_KEY", "").strip()
COACH_LLM_MODEL = os.environ.get("COACH_LLM_MODEL", "gpt-4o-mini").strip()


def call_synthesizer_api(report: dict[str, Any]) -> dict[str, Any]:
    """Optionally polish the grounded coaching report with an OpenAI-compatible LLM."""
    if not COACH_LLM_API_URL or not COACH_LLM_API_KEY:
        return report
    messages = build_synthesizer_messages(report)
    payload = json.dumps({
        "model": COACH_LLM_MODEL,
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": 500,
    }).encode()
    req = urllib.request.Request(
        COACH_LLM_API_URL,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {COACH_LLM_API_KEY}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = json.loads(resp.read().decode())
        content = body["choices"][0]["message"]["content"]
        return merge_synthesizer_json(report, content, f"api:{COACH_LLM_MODEL}")
    except Exception as exc:
        print(f"[synthesizer] skipped ({exc})", flush=True)
        return report


def infer(
    fen: str,
    history: list[str] | None,
    max_tokens: int = 1024,
    temperature: float = 0.6,
    prompt: str | None = None,
) -> dict[str, Any]:
    py = PYTHON or str(MODEL_DIR / ".venv" / "bin" / "python")
    script = MODEL_DIR / "infer.py"
    if not Path(py).exists() or not script.exists():
        raise FileNotFoundError(f"Queen runner not found at {script} / {py}")
    cmd = [
        py,
        str(script),
        "--fen",
        fen,
        "--dtype",
        DTYPE,
        "--gpu-memory-utilization",
        GPU_MEM,
        "--temperature",
        str(temperature),
        "--max-tokens",
        str(max(1, min(2048, int(max_tokens)))),
    ]
    # Only pass custom prompt for tiny readiness probes (<= 8 tokens).
    # For real chess analysis, always use Queen's native trained prompt so we
    # never poison its decoder or cause fake opening hallucinations.
    if prompt and max_tokens <= 8:
        cmd += ["--prompt", prompt]

    hist_path = None
    if history:
        fd, hist_path = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        Path(hist_path).write_text(json.dumps(history))
        cmd += ["--history", hist_path]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    finally:
        if hist_path:
            Path(hist_path).unlink(missing_ok=True)
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or proc.stdout)[-2000:])
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")]
    if not lines:
        raise RuntimeError("infer.py produced no JSON\n" + proc.stdout[-1500:])
    out = json.loads(lines[-1])
    text = out.get("text") or out.get("explanation") or ""
    out["explanation"] = text
    out["parsed_queen"] = parse_queen_output(
        text,
        fen=fen,
        best_move_uci=out.get("best_move_uci"),
        critical_line=out.get("critical_line"),
    )
    return out


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self._send(204, {})

    def do_GET(self) -> None:
        path = self.path.split("?")[0]
        if path in ("/health", "/ping", "/"):
            ready = (MODEL_DIR / "infer.py").exists()
            self._send(
                200,
                {
                    "ok": ready,
                    "model_dir": str(MODEL_DIR),
                    "model": "princeton-nlp/queen_pawn-8",
                    "service": "queen-bridge",
                    "capabilities": ["query", "analyze", "coach"],
                    "synthesizer": f"api:{COACH_LLM_MODEL}" if (COACH_LLM_API_URL and COACH_LLM_API_KEY) else "grounded-wrapper",
                },
            )
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        path = self.path.split("?")[0]
        n = int(self.headers.get("Content-Length") or 0)
        try:
            req = json.loads(self.rfile.read(n) or b"{}")
        except Exception as exc:
            self._send(400, {"error": f"Invalid JSON: {exc}"})
            return

        if path in ("/analyze", "/query"):
            try:
                fen = str(req["fen"])
                history = req.get("history") or None
                max_tokens = int(req.get("max_tokens") or 1024)
                temperature = float(req.get("temperature") or 0.6)
                prompt = req.get("prompt")
                out = infer(fen, history, max_tokens=max_tokens, temperature=temperature, prompt=prompt)
                self._send(200, out)
            except Exception as exc:
                self._send(500, {"error": str(exc)})
            return

        if path == "/coach":
            try:
                fen = str(req["fen"])
                history = req.get("history") or None
                include_queen = req.get("include_queen", True)
                queen_out = None
                queen_error = None
                if include_queen:
                    try:
                        queen_out = infer(
                            fen,
                            history,
                            max_tokens=int(req.get("max_tokens") or 1024),
                            temperature=float(req.get("temperature") or 0.6),
                        )
                    except Exception as exc:
                        queen_error = str(exc)

                report = build_coach_report(
                    fen=fen,
                    pvs=req.get("pvs"),
                    prev_fen=req.get("prev_fen"),
                    last_move_uci=req.get("last_move_uci"),
                    prev_eval_cp_white=req.get("prev_eval_cp_white"),
                    curr_eval_cp_white=req.get("curr_eval_cp_white"),
                    curr_mate_white=req.get("curr_mate_white"),
                    prev_best_uci=req.get("prev_best_uci"),
                    second_best_cp_mover=req.get("second_best_cp_mover"),
                    queen_raw_response=queen_out,
                )
                report = call_synthesizer_api(report)
                if queen_error:
                    report["queen_error"] = queen_error
                self._send(200, report)
            except Exception as exc:
                self._send(500, {"error": str(exc)})
            return

        self._send(404, {"error": "not found"})

    def log_message(self, fmt: str, *args: Any) -> None:
        print(fmt % args)


def main() -> None:
    global MODEL_DIR, PYTHON, GPU_MEM, DTYPE
    p = argparse.ArgumentParser()
    p.add_argument("--model-dir", default=str(MODEL_DIR))
    p.add_argument("--python", default=PYTHON)
    p.add_argument("--port", type=int, default=8787)
    p.add_argument("--gpu-memory-utilization", default=GPU_MEM)
    p.add_argument("--dtype", default=DTYPE)
    args = p.parse_args()
    MODEL_DIR = Path(args.model_dir)
    PYTHON = args.python
    GPU_MEM = args.gpu_memory_utilization
    DTYPE = args.dtype
    httpd = ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    print(f"queen bridge on :{args.port}  model={MODEL_DIR}")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
