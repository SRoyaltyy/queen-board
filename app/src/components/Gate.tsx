import React, { useState } from "react";
import { INVITE_CODE } from "../lib/queenBridge";

const STORAGE_KEY = "queen-board-invite";

export function Gate({ children }: { children: React.ReactNode }) {
  const [unlocked, setUnlocked] = useState(() => localStorage.getItem(STORAGE_KEY) === "ok");
  const [code, setCode] = useState("");
  const [error, setError] = useState(false);

  if (unlocked) return <>{children}</>;

  const submit = () => {
    if (code.trim().toUpperCase() === INVITE_CODE) {
      localStorage.setItem(STORAGE_KEY, "ok");
      setUnlocked(true);
    } else {
      setError(true);
    }
  };

  return (
    <main className="gate-screen">
      <div className="gate-card">
        <h1 className="gate-title">
          <span className="gate-crown" aria-hidden="true">
            ♛
          </span>
          Queen Board
        </h1>
        <p className="gate-subtitle">
          Private chess studio with Stockfish 19, grounded 3-part coaching, and live Queen 4B
          analysis. Enter your group invite code to continue.
        </p>
        <div className="gate-form">
          <input
            id="invite-code-input"
            type="text"
            className={`input input-mono ${error ? "input-error" : ""}`}
            style={{ textAlign: "center", letterSpacing: "0.14em", textTransform: "uppercase" }}
            placeholder="Invite code"
            autoFocus
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              setError(false);
            }}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
          <button id="invite-submit-btn" className="btn btn-primary" onClick={submit}>
            Enter
          </button>
        </div>
        {error && <p className="text-error">Wrong code — ask in the WhatsApp group.</p>}
        <p className="gate-foot">
          Queen runs on the group Colab GPU and connects automatically via relay.
        </p>
      </div>
    </main>
  );
}
