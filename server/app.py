"""VLM server: receives ONLY sanitized data from the extension and returns one action.

Everything that arrives is logged to logs/requests.jsonl (+ screenshots in logs/screens/)
so the leakage metric can be computed from exactly what the server saw.

Run:  uvicorn app:app --host 127.0.0.1 --port 8000
"""
from __future__ import annotations

import base64
import binascii
import json
import os
import re
import time
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import planner

LOG_DIR = Path(os.getenv("PBA_LOG_DIR", Path(__file__).parent / "logs"))
SCREEN_DIR = LOG_DIR / "screens"
SCREEN_DIR.mkdir(parents=True, exist_ok=True)
REQUEST_LOG = LOG_DIR / "requests.jsonl"

app = FastAPI(title="Privacy-Preserving Browser Assistant - VLM server", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^chrome-extension://[a-p]{32}$",
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


class NextActionRequest(BaseModel):
    session_id: str = Field(max_length=64)
    step: int = Field(ge=1, le=1000)
    mode: Literal["masked", "raw"] = "masked"  # also used in a file name, so it must stay a closed set
    task: str = Field(max_length=4000)
    background: str = Field("", max_length=2000)  # user's masked "about me" text for open questions
    screenshot: str | None = None  # base64 JPEG
    page: dict
    user_data: list[dict] = []
    history: list[dict] = []


@app.get("/health")
async def health():
    info = {"status": "ok", "planner": planner.PLANNER}
    if planner.PLANNER == "ollama":
        info["model"] = planner.MODEL
        status = await planner.ollama_status()  # answers within ~1 s even while the model is working
        info["ollama_reachable"] = status != "down"
        info["ollama_busy"] = status == "busy"
    return info


@app.post("/v1/next-action")
async def next_action(req: NextActionRequest):
    received = time.time()
    session = re.sub(r"[^A-Za-z0-9-]", "", req.session_id)[:64] or "unknown"

    screenshot_file = None
    if req.screenshot:
        try:
            img = base64.b64decode(req.screenshot, validate=True)
        except binascii.Error as e:
            raise HTTPException(400, "screenshot is not valid base64") from e
        screenshot_file = SCREEN_DIR / f"{session}_{req.step:03d}_{req.mode}.jpg"
        screenshot_file.write_bytes(img)

    t0 = time.perf_counter()
    error = None
    try:
        action, raw, stats = await planner.plan_next_action(req)
    except (planner.PlannerError, json.JSONDecodeError) as e:
        action, raw, stats, error = None, None, {}, str(e)
    model_ms = (time.perf_counter() - t0) * 1000

    record = {
        "received_at": received,
        **req.model_dump(exclude={"screenshot"}),
        "screenshot_file": screenshot_file.name if screenshot_file else None,
        "planner": planner.PLANNER,
        "model": planner.MODEL if planner.PLANNER == "ollama" else None,
        "response": action,
        "raw_model_output": raw,
        "error": error,
        "model_ms": round(model_ms, 1),
        "model_stats": stats,
    }
    with REQUEST_LOG.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")

    if error:
        raise HTTPException(502, error)
    return {"action": action, "timing": {"model_ms": round(model_ms, 1)}, "model_stats": stats}
