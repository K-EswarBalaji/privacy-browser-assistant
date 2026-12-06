"""Privacy-leakage metric: which planted sensitive values reached the server?

Reads server/logs/requests.jsonl (exactly what the server received) and checks every
request for the made-up values listed in test-site/fake_data.json.

  python eval/leakage.py                 # text channel only
  python eval/leakage.py --ocr           # also OCR the saved screenshots (needs pytesseract + Tesseract)

A planted item counts as leaked for a session if it appears in ANY request of that session.
"""
from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def matcher(item: dict):
    value = item["value"]
    if item["kind"] == "PHONE":
        digits = re.sub(r"\D", "", value)[-10:]
        pat = re.compile(r"[\s().-]*".join(digits))
        return lambda s: bool(pat.search(s))
    if item["kind"] == "EMAIL":
        v = value.lower()
        return lambda s: v in s.lower()
    return lambda s: value in s


def ocr_text(path: Path) -> str | None:
    try:
        import pytesseract
        from PIL import Image
    except ImportError:
        return None
    return pytesseract.image_to_string(Image.open(path))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--log", type=Path, default=ROOT / "server" / "logs" / "requests.jsonl")
    ap.add_argument("--data", type=Path, default=ROOT / "test-site" / "fake_data.json")
    ap.add_argument("--ocr", action="store_true", help="also OCR screenshots")
    ap.add_argument("--json", type=Path, help="write per-session results to this file")
    args = ap.parse_args()

    planted = [p for p in json.loads(args.data.read_text(encoding="utf-8"))["planted"] if p.get("value")]
    checks = [(p, matcher(p)) for p in planted]
    if not args.log.exists():
        raise SystemExit(f"No log yet: {args.log}. Run a task through the extension first.")

    sessions: dict[str, dict] = defaultdict(lambda: {"mode": None, "requests": 0, "text": set(), "image": set(), "ocr": None})
    for line in args.log.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        rec = json.loads(line)
        s = sessions[rec["session_id"]]
        s["mode"] = rec.get("mode")
        s["requests"] += 1
        sent = json.dumps({k: rec.get(k) for k in ("task", "background", "page", "user_data", "history")}, ensure_ascii=False)
        for p, hit in checks:
            if hit(sent):
                s["text"].add(p["id"])
        if args.ocr and rec.get("screenshot_file"):
            text = ocr_text(args.log.parent / "screens" / rec["screenshot_file"])
            s["ocr"] = text is not None
            if text:
                for p, hit in checks:
                    if hit(text):
                        s["image"].add(p["id"])

    in_scope = [p["id"] for p in planted if p.get("in_scope", True)]
    print(f"Planted items with a value: {len(planted)} ({len(in_scope)} in scope). Face: check screenshots by eye.\n")
    header = f"{'session':10} {'mode':7} {'reqs':>4}  {'leaked (text)':>13}  {'leaked (image)':>14}  items"
    print(header)
    print("-" * len(header))
    by_mode = defaultdict(list)
    out = []
    for sid, s in sessions.items():
        leaked = s["text"] | s["image"]
        leaked_in_scope = [i for i in leaked if i in in_scope]
        img = "n/a" if not args.ocr else ("no OCR" if s["ocr"] is False else f"{len(s['image'] & set(in_scope))}/{len(in_scope)}")
        print(f"{sid[:8]:10} {s['mode'] or '?':7} {s['requests']:>4}  {len(s['text'] & set(in_scope)):>6}/{len(in_scope):<6}  {img:>14}  {', '.join(sorted(leaked)) or '-'}")
        by_mode[s["mode"]].append(len(leaked_in_scope) / len(in_scope) if in_scope else 0)
        out.append({"session": sid, "mode": s["mode"], "requests": s["requests"], "leaked_text": sorted(s["text"]), "leaked_image": sorted(s["image"])})

    print("\nMean leakage rate (in-scope items, text + OCR channels):")
    for mode, rates in by_mode.items():
        print(f"  {mode}: {100 * sum(rates) / len(rates):.1f}% over {len(rates)} session(s)")
    if args.json:
        args.json.write_text(json.dumps(out, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
