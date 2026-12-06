"""Keeps the assistant from inventing things in free-text answers.

  about the user     only sentences the user wrote in "About me", copied, never rewritten by the model
  about the company  only sentences supported by the job page or a public web summary
  anything else      the user is asked

A prompt alone does not stop a 3B model from inventing experience, so these are code checks on its output.
"""
from __future__ import annotations

import os
import re

import httpx

WEB_LOOKUP = os.getenv("PBA_WEB_LOOKUP", "1") != "0"
_TOKEN = re.compile(r"\{[A-Z]+_\d+\}")

_ABOUT_ME = re.compile(r"\b(your|yourself|project|experience|skills?|strengths?|weakness|achievement|accomplish\w*|a time|"
                       r"you (have|had|built|made|led|worked|did|solved|used)|hire you)\b", re.I)
_WHY = re.compile(r"\bwhy\b|(interests?|attracts?|excites?|motivates?) you", re.I)
_COMPANY = re.compile(r"\b(know|heard?|understand|learn\w*|write|tell|describe|think|opinion|say)\b.{0,25}\babout\b|"
                      r"what does .+ do\b|about (us|the company|this company|our company)", re.I)


def question_kind(label) -> str:
    """'company', 'why' (why this job/company) or 'me'. Unclear questions count as 'me', the stricter kind."""
    label = str(label or "")
    if _ABOUT_ME.search(label):
        return "me"
    return "why" if _WHY.search(label) else "company" if _COMPANY.search(label) else "me"


def sentences(text) -> list[str]:
    return [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", str(text or "")) if len(s.strip()) > 2]


def user_facts(background, limit=None) -> list[str]:
    """The user's own sentences. Ones with placeholders are left out: their real length is not known here."""
    out = []
    for s in sentences(background):
        if _TOKEN.search(s):
            continue
        if re.match(r"(Built|Led|Made|Won|Wrote|Ran|[A-Z][a-z]+ed)\b", s):
            s = "I " + s[0].lower() + s[1:]  # "Built an app." -> "I built an app."
        if not limit or len(s) <= int(limit):
            out.append(s)
    return out


def join_facts(facts, limit=None) -> str:
    text = ""
    for f in facts:
        longer = f"{text} {f}".strip()
        if limit and len(longer) > int(limit):
            break
        text = longer
    return text


def _words(s) -> list[str]:
    return re.findall(r"[a-z0-9]+", str(s or "").lower())


def _stems(s) -> set[str]:
    return {w[:5] for w in _words(s)}


_FIRST_PERSON = re.compile(r"\b(i|i'm|i've|i'd|me|my|mine|myself|we|our|us)\b", re.I)
_CLAIM = re.compile(r"experience|expertise|skill|background|knowledge|proficien|qualif|degree|career|passion|"
                    r"\b(i|we)\s*('ve|have|had|was|were|worked|built|led|designed|developed|trained|created|published|used|did|made|"
                    r"studied|helped|know|am an?|'m an?)\b|\bmy (work|project|team|research|previous|past|time|role|job)", re.I)
_FILLER = {w[:5] for w in ("company role position this that with their which would because want like join work working interest "
                           "interested interests appeals attracts exciting opportunity contribute impact focus team mission help "
                           "about these they your also from into more being".split())}


def supported(answer, source, allow_first_person) -> str:
    """Keeps only the sentences of an answer that the source backs up and that claim nothing about the user."""
    known = _stems(source)
    source_stems = [_stems(x) for x in sentences(source)] or [known]
    numbers = set(re.findall(r"\d+", source))
    keep = []
    for s in sentences(answer):
        first = bool(_FIRST_PERSON.search(s))
        if _TOKEN.search(s) or (first and (not allow_first_person or _CLAIM.search(s))):
            continue
        if set(re.findall(r"\d+", s)) - numbers:
            continue
        # Names (capitalised words after the first) must all be in the source.
        if any(n.lower()[:5] not in known for n in re.findall(r"(?<=\s)[A-Z][A-Za-z]{2,}", s)):
            continue
        # Each sentence must come from ONE sentence of the source. Otherwise facts about different things get joined
        # ("DocuLens, an open-source OCR toolkit", when the toolkit is another product).
        content = [w[:5] for w in _words(s) if len(w) > 3 and w[:5] not in _FILLER]
        need = 0.5 if first else 0.7
        pool = [known] if first else source_stems
        if content and max(sum(w in p for w in content) for p in pool) / len(content) >= need:
            keep.append(s)
    return " ".join(keep)


def quote(source, name, limit=None) -> str:
    """Up to three sentences about the company, word for word."""
    if not name:
        return ""
    first = name.split()[0].lower()
    good, after_good = [], False
    for s in sentences(source):
        s = re.sub(r"^About [^:.]{2,60}:\s*(\w)", lambda m: m.group(1).upper(), s)  # "About X: founded in ..." -> "Founded in ..."
        about = first in s.lower() or (after_good and re.match(r"(Its?|They|The company)\b", s))
        after_good = bool(about and 40 <= len(s) <= 300 and s.endswith(".") and not _TOKEN.search(s)
                          and not re.search(r"\b(AI|assistant|instructions|apply|click|password|you|your|we|our|I|me|my)\b", s, re.I))
        if after_good:
            good.append(s)
    return join_facts(list(dict.fromkeys(good))[:3], limit)


# ---------------------------------------------------------------- short fields, dropdowns and radio buttons
_FROM_PAGE = re.compile(r"position|job title|role|applying for|search", re.I)


def is_grounded(text, label, req) -> bool:
    """Is a typed value something the user said? Placeholders always are."""
    rest = _words(_TOKEN.sub(" ", str(text or "")))
    if not rest:
        return True
    source = " ".join([req.task or "", getattr(req, "background", "") or "", *(str(d.get("value") or "") for d in req.user_data)])
    if _FROM_PAGE.search(str(label or "")):
        source += " " + ((req.page or {}).get("text") or "")
    return set(rest) <= set(_words(source))


def choice_needs_user(option, question, req) -> bool:
    """A dropdown or radio choice that nothing the user saved (or, for the job title, the page) supports."""
    page = ((req.page or {}).get("text") or "") if _FROM_PAGE.search(str(question or "")) else ""
    source = set(_words(" ".join([req.task or "", getattr(req, "background", "") or "", *(str(d.get("value") or "") for d in req.user_data), page])))
    useful = {w for w in _words(option) if w not in {"years", "year", "days", "the", "a", "of", "in", "or", "and", "with"}}
    return not (useful & source)


# ---------------------------------------------------------------- company facts from the internet
_NAME = r"([A-Z][\w&-]*(?:\s+[A-Z][\w&-]*){0,3})"
_NOT_A_COMPANY = {"you", "us", "me", "your", "this", "the", "our", "job", "role", "company"}
_SUFFIX = re.compile(r"\b(ltd|limited|inc|incorporated|corp|corporation|llc|plc|pvt|private|company|technologies)\b")
_cache: dict[str, str] = {}


def company_name(label, page_text) -> str | None:
    for pattern, text in ((r"\b(?:about|join|at|for|with)\s+" + _NAME, label), (r"\bAbout " + _NAME, page_text)):
        for m in re.finditer(pattern, str(text or "")):
            if m.group(1).split()[0].lower() not in _NOT_A_COMPANY:
                return m.group(1)
    return None


def _plain(name) -> str:
    return " ".join(_SUFFIX.sub(" ", re.sub(r"\(.*?\)|[^\w\s]", " ", name.lower())).split())


async def company_facts(name) -> str:
    """A short public description of exactly this company, or "" (DuckDuckGo's free API). Only the company's name is sent."""
    if not WEB_LOOKUP or not name:
        return ""
    if name in _cache:
        return _cache[name]
    params = {"q": name, "format": "json", "no_html": 1, "skip_disambig": 1}
    try:
        async with httpx.AsyncClient(timeout=5, headers={"User-Agent": "job-form-assistant/0.1"}) as client:
            r = await client.get("https://api.duckduckgo.com/", params=params)
            r.raise_for_status()
            data = r.json()
    except (httpx.HTTPError, ValueError):
        return ""  # no internet: the job page alone is used
    extract = data.get("AbstractText") or ""
    text = ""
    if _plain(data.get("Heading") or "") == _plain(name) and re.search(
            r"\b(company|corporation|firm|bank|business|conglomerate|multinational|start-?up|organi[sz]ation|manufacturer|retailer)\b", extract, re.I):
        text = " ".join(s for s in sentences(extract) if not re.search(r"controvers|allegation|fraud|lawsuit|scandal", s, re.I))[:1500]
    _cache[name] = text
    return text
