"""Builds cloud/kaggle_ollama.ipynb. Run: python cloud/build_notebook.py

The notebook runs Ollama on a free Kaggle (or Colab) GPU and opens a temporary
Cloudflare tunnel, so the local server can reach it through OLLAMA_URL.
"""
import json
from pathlib import Path

MODEL = "qwen2.5vl:3b"

cells = [
    ("markdown", """# Privacy-Preserving Browser Assistant: model server on a free GPU

Runs **Ollama + {model}** on this notebook's GPU and prints a public `https://….trycloudflare.com` address.
Paste that address into `start-cloud.bat` on your laptop.

**Before running:** in the right-hand panel set **Accelerator → GPU T4 x2** (or P100) and **Internet → On**.
Kaggle needs a phone-verified account for both. Then click **Run All**.

Only masked data reaches this notebook: the extension replaces names, emails, phones and passwords with placeholders
and covers them in the screenshot before anything leaves your laptop.

Keep this tab open while you use the assistant. Stop the session when you are done (it uses your weekly GPU hours).
""".replace("{model}", MODEL)),
    ("code", """# 1. Check the GPU
!nvidia-smi --query-gpu=name,memory.total --format=csv || echo 'NO GPU: set Accelerator to GPU in the right-hand panel'"""),
    ("code", """# 2. Install Ollama (about 1 minute)
!apt-get -qq update > /dev/null && apt-get -qq install -y zstd pciutils lshw > /dev/null
!curl -fsSL https://ollama.com/install.sh | sh"""),
    ("code", """# 3. Start Ollama in the background
import os, subprocess, time, urllib.request
env = dict(os.environ, OLLAMA_HOST="0.0.0.0:11434", OLLAMA_KEEP_ALIVE="-1")
ollama = subprocess.Popen(["ollama", "serve"], env=env, stdout=open("ollama.log", "w"), stderr=subprocess.STDOUT)
for _ in range(60):
    try:
        print("Ollama", urllib.request.urlopen("http://127.0.0.1:11434/api/version").read().decode()); break
    except Exception:
        time.sleep(1)
else:
    print(open("ollama.log").read()[-2000:])"""),
    ("code", """# 4. Download the model (about 3 GB, 1-2 minutes)
!ollama pull {model}""".replace("{model}", MODEL)),
    ("code", """# 5. Warm-up: loads the model onto the GPU and measures one step
import json, time, urllib.request
body = {"model": "{model}", "stream": False, "keep_alive": -1,
        "messages": [{"role": "user", "content": "Reply with the word ready."}]}
t = time.time()
req = urllib.request.Request("http://127.0.0.1:11434/api/chat", json.dumps(body).encode(), {"Content-Type": "application/json"})
print(json.loads(urllib.request.urlopen(req, timeout=600).read())["message"]["content"], f"({time.time() - t:.1f} s)")
!ollama ps""".replace("{model}", MODEL)),
    ("code", """# 6. Open a public tunnel (free Cloudflare quick tunnel, no account needed)
import re, subprocess, time
!curl -fsSL -o cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x cloudflared
tunnel = subprocess.Popen(["./cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:11434",
                           "--http-host-header", "localhost:11434"],
                          stdout=open("tunnel.log", "w"), stderr=subprocess.STDOUT)
url = None
for _ in range(60):
    m = re.search(r"https://[a-z0-9-]+\\.trycloudflare\\.com", open("tunnel.log").read())
    if m:
        url = m.group(0); break
    time.sleep(1)
print("=" * 70)
print("PASTE THIS INTO start-cloud.bat:", url or "not found, see tunnel.log below")
print("=" * 70)
if not url:
    print(open("tunnel.log").read()[-2000:])"""),
    ("code", """# 7. Keep the session alive and show each request. Stop this cell (or the session) when you are done.
import time, subprocess
print("Serving. Leave this tab open. Requests seen by Ollama:")
seen = 0
while True:
    lines = open("ollama.log").read().splitlines()
    for line in lines[seen:]:
        if "/api/chat" in line:
            print(line[-120:])
    seen = len(lines)
    if ollama.poll() is not None or tunnel.poll() is not None:
        print("Ollama or the tunnel stopped. Re-run cells 3 and 6."); break
    time.sleep(10)"""),
]

nb = {
    "nbformat": 4, "nbformat_minor": 5,
    "metadata": {"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
                 "language_info": {"name": "python"},
                 "accelerator": "GPU", "colab": {"gpuType": "T4"}},
    "cells": [],
}
for i, (kind, src) in enumerate(cells):
    cell = {"cell_type": kind, "id": f"c{i}", "metadata": {}, "source": src.splitlines(keepends=True)}
    if kind == "code":
        cell.update(execution_count=None, outputs=[])
    nb["cells"].append(cell)

out = Path(__file__).with_name("kaggle_ollama.ipynb")
out.write_text(json.dumps(nb, indent=1), encoding="utf-8")
print("wrote", out)
