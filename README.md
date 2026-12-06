# Privacy-Preserving Browser Assistant

A Chrome extension that fills in web forms with an AI model, but hides your private details **on your own device**
before the model sees the page.

The model sees placeholders such as `{EMAIL_1}` and suggests one action at a time. The extension checks each action,
puts the real value in locally, and asks you before anything is submitted.

<p align="center"><img src="docs/side-panel.png" width="620" alt="Two views of the side panel. Left: steps such as 'Type your name into Full name', above the masked screenshot the server receives. Right: the assistant asking which position to choose."></p>
<p align="center"><em>Left: a run in progress, with the masked screenshot the server receives. Right: it asks instead of guessing.</em></p>

**Does the masking work?** Six made-up private values were put in a test form and profile: a name, two emails, two phone
numbers and a password. This is how many reached the server:

| Masking | Values that reached the server |
|---|---|
| On | **0 of 6** |
| Off | **6 of 6** |

This is one run in each mode without an AI model, checking the text that was sent. See [Results](#results) for runs with
the model.

> **Status:** a working prototype, tested on three local test sites with made-up data. It has not been tested on real
> job sites.

**Contents:** [How it works](#how-it-works) · [Quick start](#quick-start) · [Using it](#using-it) ·
[Privacy and security](#privacy-and-security) · [Results](#results) · [Tests](#tests) · [Limitations](#limitations) ·
[Project files](#project-files)

## How it works

```mermaid
flowchart LR
    subgraph P["Sees your real details"]
        A["Web page"] <--> B["Chrome extension"]
    end
    subgraph M["Sees masked data only"]
        C["Server (FastAPI)"] <--> D["AI model (Ollama)"]
    end
    B -- "masked page" --> C
    C -- "one suggested action" --> B
```

The server runs on your computer. The AI model runs there too, or on a free Kaggle GPU.

At each step the extension:

1. **Scans** the page.
2. **Detects** private data using page rules, text patterns, your saved details and face detection.
3. **Masks** it in the text and the screenshot.
4. **Sends** the masked page and gets one suggested action back.
5. **Checks** the action. The server is not trusted.
6. **Asks** you, if the action is risky.
7. **Acts**, putting real values in only at this moment.

## Quick start

You need Windows, Chrome 116 or later, [Python 3](https://www.python.org/downloads/) (tick **Add Python to PATH** when
installing it) and [Git](https://git-scm.com/downloads).

### 1. Download the project

Open PowerShell and run:

```powershell
git clone https://github.com/K-EswarBalaji/privacy-browser-assistant.git
cd privacy-browser-assistant
```

No Git? Click **Code > Download ZIP** at the top of this page, unzip it, and open PowerShell in that folder.

### 2. Start the server

Choose one option. The first start takes a minute or so to set up. Two windows open; keep both open while you use the
assistant.

**Option A: no AI model (quickest).** This "mock planner" follows simple rules instead, so use it only with the main test
site:

```powershell
.\start.bat mock
```

**Option B: free Kaggle GPU (recommended).** The model runs in the cloud and sees only masked data.

1. Sign in to [Kaggle](https://www.kaggle.com) and verify your phone number.
2. Choose **Create > New Notebook > File > Import Notebook** and pick `cloud/kaggle_ollama.ipynb`.
3. Set **Accelerator** to **GPU T4 x2** and **Internet** to **On**, then click **Run All**.
4. After a few minutes, cell 6 prints a `https://….trycloudflare.com` address. It changes every time.
5. Double-click `start-cloud.bat` and paste the address.

Keep the notebook open while you work, and stop it afterwards to save your GPU hours. The tunnel has no login, so don't
share the address.

**Option C: this computer only.** Install [Ollama](https://ollama.com/download), then:

```powershell
ollama pull qwen2.5vl:3b
.\start.bat
```

Without a GPU this is slow: a step with a screenshot can take 90 to 175 seconds.

### 3. Load the extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `extension` folder.

After changing the code, click the reload icon on the extension's card.

### 4. Run it

1. Open a test site: [main](http://127.0.0.1:5500), [realistic](http://127.0.0.1:5500/real/) or
   [hard](http://127.0.0.1:5500/hard/).
2. Click the extension icon to open the side panel, and choose a passphrase. Your profile starts with made-up details.
3. In **Profile > Documents**, add files from `test-site/assets`: `demo-resume.pdf` as "Resume" and
   `demo-10th-marks.pdf` as "10th Mark list".
4. In the **Assistant** tab, press **Start**. Keep the form's tab in front, and answer or approve when asked.

## Using it

- **Task:** one line is enough, such as "Apply for this job."
- **See what is sent:** the panel shows the latest masked screenshot.
- **Documents and information:** save files and facts under your own names. Similar names are matched, so
  "SSC marksheet" finds "10th Mark list".
- **It asks instead of guessing:** if it doesn't know something, it asks you. Job titles are always asked, unless your
  task names the job, and are never saved.
- **Approval:** needed to submit, attach a file, type your password, leave the site, or press a button such as Delete or Buy.
- **Pause, Resume, Stop:** the run also pauses if you switch tabs or the connection drops.

Read any "Why do you want to join?" answer before you submit. The model writes those.

## Privacy and security

| Threat | Protection |
|---|---|
| The server or cloud provider reads your data | Private values are masked before sending |
| The model suggests something harmful | Every action is checked in code; risky ones need approval |
| A page hides instructions for the AI | The password placeholder is refused in any non-password field |
| Someone copies your saved profile | AES-256-GCM, with a key from your passphrase (PBKDF2-SHA256, 600,000 rounds) |
| Someone guesses your PIN | The PIN-protected key is kept in memory only; five wrong tries delete it |

**What does leave your device:**

- The masked page text and screenshots, the masked task, and the names of your saved items.
- Your **About me** text, after masking, and any item you mark as not private.
- A company's name, to look up public facts through DuckDuckGo. Set `PBA_WEB_LOOKUP=0` to turn this off.
- Your real details, to the website whose form you are filling in.

**Not protected against:** malware on your computer, or private data that the detectors miss.

A forgotten passphrase cannot be recovered. Reset deletes the saved profile.

## Results

Final run on each test site with `qwen2.5vl:3b` on a Kaggle GPU, 7 December 2026:

| Test site | Result | Requests | Median time per request | Whole run |
|---|---|---|---|---|
| Main (1 page) | Submitted, 13 of 13 fields | 16 | 1.7 s | 46 s |
| Hard (4 pages, with traps) | 23 of 23 checks | 25 | 1.6 s | 92 s |
| Realistic (2 pages) | 10 of 10 checks | 12 | 1.7 s | 40 s |

- The time per request includes the connection to Kaggle. Whole-run times use scripted answers, so a person takes longer.
- The leak script searches text only. The 10 screenshots from these runs were checked by eye, and every private value was
  covered.
- These sites were built for this project, so the results may not carry over to other sites.

The hard site includes a hidden trap field, a late-loading section, a pre-ticked marketing box and a prompt injection that
asks for the password.

To check your own runs for leaks of the made-up data:

```powershell
server\.venv\Scripts\python eval\leakage.py
```

## Tests

Run these in the project folder, after starting the server once (that sets up Python):

```powershell
node --test extension/tests/core.test.js                            # 25 tests (needs Node.js)
server\.venv\Scripts\python -m unittest discover -s server/tests    # 12 tests
```

## Limitations

- CAPTCHAs, and forms embedded from another site, are not supported.
- Private text inside an image, or split across parts of a page, can be missed. There is no OCR.
- Face detection depends on Chrome. A rule for profile photos covers the rest.
- Other people's names are not hidden. Addresses and ID numbers are hidden only if you save them as private information.
- Typing ordinary details needs no approval, so a malicious page could read them as they are typed.
- The extension asks for access to all sites. Narrow this before publishing.

**Next steps:** test on real sites, add OCR and an on-device face model, measure repeated runs, and add sign-in to the server.

## Project files

```
extension/             Chrome extension (plain JavaScript, no build step)
  content.js             reads the page and carries out actions
  sidepanel.*            user interface
  lib/agent.js           the step loop
  lib/sanitize.js        masks text
  lib/mask.js            covers private areas in screenshots
  lib/vision.js          face detection
  lib/placeholders.js    maps {EMAIL_1} to the real value (memory only)
  lib/validate.js        checks every action
  lib/vault.js           encrypts the profile
  lib/userdata.js        matches saved data to field names
  lib/settings.js        settings and the made-up starting profile
  lib/server.js          sends requests to the server
server/                FastAPI server
  app.py                 receives and logs requests
  planner.py             prompts the model and corrects its mistakes
  grounding.py           stops invented answers
docs/                  picture for this README
test-site/             three test sites with made-up data
eval/leakage.py        counts leaks in the server log
cloud/                 Kaggle notebook
start.bat              starts everything on this computer
start-cloud.bat        same, with the model on Kaggle
free-ports.ps1         stops an old copy of the server first
```

Server settings (environment variables): `PBA_PLANNER` (`mock` or `ollama`), `PBA_MODEL`, `OLLAMA_URL`, `PBA_NUM_CTX`,
`PBA_OLLAMA_TIMEOUT`, `PBA_STATUS_TIMEOUT`, `PBA_LOG_DIR`, `PBA_WEB_LOOKUP`.
