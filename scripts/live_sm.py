"""Источник живых данных: sportmail.ru (структурированный JSON + AJAX-эндпоинт матча).
Отдаёт счёт, точные периоды, ОТ/Б, ход матча с точной стороной команды (options.reverse) и статистику."""
import datetime as dt, json, logging, re, time, urllib.request
from html.parser import HTMLParser
from pathlib import Path

log = logging.getLogger("live")
BASE = "https://sportmail.ru"
HDR = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Accept": "text/html,*/*;q=0.8",
    "Accept-Language": "ru-RU,ru;q=0.9",
}
ALIAS = {
    "торпедо нн": "Торпедо",
    "шанхай дрэгонс": "Драконы",
    "шанхайские драконы": "Драконы",
    "сочи": "ХК Сочи",
    "динамо москва": "Динамо М",
    "динамо минск": "Динамо Мн",
    "динамо мск": "Динамо М",
    "динамо мн": "Динамо Мн",
    "металлург": "Металлург Мг",
    "металлург магнитогорск": "Металлург Мг",
    "металлург мг": "Металлург Мг",
    "салават юлаев": "Салават Юлаев",
    "ак барс": "Ак Барс",
    "хк сочи": "ХК Сочи",
    "динамо м": "Динамо М",
}


def get(url: str, extra: dict | None = None) -> str:
    u = url if url.startswith("http") else BASE + url
    u += ("&" if "?" in u else "?") + f"_={int(time.time() * 1000)}"
    hdr = {**HDR, "Cache-Control": "no-cache", "Pragma": "no-cache", **(extra or {})}
    with urllib.request.urlopen(urllib.request.Request(u, headers=hdr), timeout=25) as r:
        return r.read().decode("utf-8", "replace")


class _T(HTMLParser):
    def __init__(self):
        super().__init__()
        self.out, self.skip, self.links = [], 0, []

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript"):
            self.skip += 1
        if tag == "a":
            h = dict(attrs).get("href") or ""
            if re.search(r"/hockey-khl/\d+/match/\d+", h):
                self.links.append(h)

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript") and self.skip:
            self.skip -= 1

    def handle_data(self, d):
        if not self.skip and d.strip():
            self.out.append(d.strip())


def text_of(html: str):
    p = _T()
    p.feed(html)
    return re.sub(r"\s+", " ", " ".join(p.out).replace("\xa0", " ")), p.links


def match_links(html: str) -> list[str]:
    _, links = text_of(html)
    html_links = re.findall(r'href=["\']([^"\']*/hockey-khl/\d+/match/\d+/?)["\']', html)
    out, seen = [], set()
    for h in links + html_links:
        m = re.search(r"/hockey-khl/(\d+)/match/(\d+)", h)
        if m and m.group(2) not in seen:
            seen.add(m.group(2))
            out.append(f"/hockey-khl/{m.group(1)}/match/{m.group(2)}/")
    return out


def norm(name: str, known: list[str]) -> str | None:
    n = re.sub(r"\s+", " ", name.strip().strip("«»\"")).casefold()
    if n in ALIAS:
        return ALIAS[n]
    for k in known:
        if k.casefold() == n:
            return k
    for k in known:
        if n.startswith(k.casefold()) or k.casefold().startswith(n):
            return k
    return None


def _mins(t: str) -> int:
    m, s = t.split(":")
    return int(m) * 60 + int(s)


def state_of(html: str):
    tag = "__PRELOADED_STATE__PAGE = "
    i = html.find(tag)
    if i < 0:
        return None
    try:
        return json.JSONDecoder().raw_decode(html[i + len(tag):])[0]
    except ValueError:
        return None


def ajax_url(html: str) -> str | None:
    m = re.search(r'"refresh":\s*\d+,\s*"url":\s*"([^"]+)"', html)
    return BASE + m.group(1).replace("\\/", "/") if m else None


def _parse_tabs(tabs: list, home: str, away: str):
    events, stats = [], []
    for tab in tabs or []:
        if not isinstance(tab, dict):
            continue
        items = (tab.get("content") or {}).get("items") or (tab.get("data") or {}).get("tables") or []
        for block in items:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "periods" and isinstance(block.get("tbody"), list):
                title = str(block.get("title") or "")
                per_m = re.search(r"(\d)", title)
                per = 4 if "овертайм" in title.lower() else 5 if "буллит" in title.lower() else (int(per_m.group(1)) if per_m else None)
                for row in block["tbody"]:
                    if not isinstance(row, dict):
                        continue
                    cells = row.get("cells") or []
                    time_c = next((c for c in cells if isinstance(c, dict) and c.get("type") == "text" and re.match(r"^\d{1,3}:\d{2}$", str(c.get("text") or ""))), None)
                    icon_c = next((c for c in cells if isinstance(c, dict) and c.get("type") == "icon"), None)
                    text_c = next((c for c in cells if isinstance(c, dict) and c.get("type") == "text" and c is not time_c and c.get("text")), None)
                    if not time_c and not text_c:
                        continue
                    icon = str((icon_c or {}).get("icon") or "")
                    side = 1 if (row.get("options") or {}).get("reverse") else 0
                    t_str = str((time_c or {}).get("text") or "")
                    player = str((text_c or {}).get("text") or "").strip()
                    info = str((text_c or {}).get("info") or "").strip()
                    if "goal" in icon:
                        sit = (
                            "большинство, п.в." if "emptyplus" in icon else
                            "меньшинство, п.в." if "emptyminus" in icon else
                            "пустые ворота" if "empty" in icon else
                            "большинство" if "plus" in icon else
                            "меньшинство" if "minus" in icon else
                            "буллит" if "bullet" in icon else ""
                        )
                        events.append({"t": t_str, "per": per, "k": "goal", "h": side, "p": player, "a": info, "sit": sit})
                    elif "removal" in icon:
                        mm = re.search(r"(\d+)", icon)
                        events.append({
                            "t": t_str, "per": per, "k": "pen", "h": side,
                            "team": away if side else home,
                            "p": player or "Командный штраф",
                            "m": int(mm.group(1)) if mm else 2, "d": info,
                        })
            elif btype == "stats" and isinstance(block.get("items"), list):
                for it in block["items"]:
                    if isinstance(it, dict) and it.get("title") and it.get("team1") is not None and it.get("team2") is not None:
                        v1 = it["team1"].get("value") if isinstance(it["team1"], dict) else it["team1"]
                        v2 = it["team2"].get("value") if isinstance(it["team2"], dict) else it["team2"]
                        stats.append([str(it["title"]), str(v1), str(v2)])
    events.sort(key=lambda e: (_mins(e["t"]) if re.match(r"^\d{1,3}:\d{2}$", e["t"]) else 0, e.get("per") or 0))
    hg = ag = 0
    for e in events:
        if e["k"] == "goal" and "s" not in e:
            if e.get("h") == 0:
                hg += 1
            elif e.get("h") == 1:
                ag += 1
            e["s"] = [hg, ag]
    return events, stats


def read_state(state, mid, home: str, away: str, known: list[str]):
    """Читает структурированные поля data.details / data.tabs / data.posts."""
    if not isinstance(state, dict):
        return None
    root = state.get("data") if isinstance(state.get("data"), dict) else state.get("page_data") if isinstance(state.get("page_data"), dict) else state
    details = root.get("details") if isinstance(root, dict) else None
    info: dict = {}
    if isinstance(details, dict) and isinstance(details.get("teams"), list) and len(details["teams"]) == 2:
        sc = [str(t.get("score", "")) for t in details["teams"]]
        if all(v.isdigit() for v in sc):
            info["score"] = [int(v) for v in sc]
        st = details.get("status") or {}
        info["status"] = st.get("short") or st.get("descr") or ""
        info["played"] = bool(st.get("is_played"))
        info["online"] = bool(st.get("is_online"))
        extra = str(details.get("extra") or "").strip()
        if extra:
            info["extra"] = extra
            info["ot"] = bool(re.search(r"ОТ|OT|Б|SO", extra, re.I))
            info["so"] = bool(re.search(r"Б|SO", extra, re.I))
        si = details.get("score_info")
        if isinstance(si, list) and si and isinstance(si[0], dict) and si[0].get("text"):
            info["periods"] = [x.strip() for x in str(si[0]["text"]).split(",") if x.strip()]
        mi = details.get("match_info") or {}
        dti = mi.get("datetime") or {}
        raw_dt = str(dti.get("datetime") or "")
        if re.match(r"\d{4}-\d{2}-\d{2}", raw_dt):
            info["date"] = raw_dt[:10]
        if dti.get("time"):
            info["time"] = str(dti["time"])[:5]
        if isinstance(mi.get("arena"), dict) and mi["arena"].get("title"):
            info["arena"] = str(mi["arena"]["title"])
        if mi.get("audience"):
            info["att"] = mi["audience"]

    tabs = root.get("tabs") if isinstance(root, dict) else None
    if isinstance(tabs, list):
        evs, stats = _parse_tabs(tabs, home, away)
        if evs:
            info["events"] = evs
        if stats:
            info["stats"] = stats

    posts = root.get("posts") if isinstance(root, dict) else None
    if not posts and isinstance(tabs, list):
        for tab in tabs:
            if isinstance(tab, dict) and tab.get("alias") == "translation":
                tp = (tab.get("data") or {}).get("posts")
                if isinstance(tp, (dict, list)):
                    posts = tp
                    break
    if not info.get("events") and isinstance(posts, (dict, list)):
        items = [i for v in (posts.values() if isinstance(posts, dict) else [posts]) if isinstance(v, list) for i in v]
        evs = []
        for it in items:
            if not isinstance(it, dict) or not isinstance(it.get("text"), dict):
                continue
            tx, t = it["text"], str(it.get("time") or "")
            if not re.match(r"\d{1,3}:\d{2}$", t):
                continue
            icon = str(it.get("icon") or "")
            if it.get("type") == "goal":
                sc = re.match(r"(\d+)\s*:\s*(\d+)", str(tx.get("score") or ""))
                if not sc:
                    continue
                sit = (
                    "большинство, п.в." if "emptyplus" in icon else
                    "меньшинство, п.в." if "emptyminus" in icon else
                    "пустые ворота" if "empty" in icon else
                    "большинство" if "plus" in icon else
                    "меньшинство" if "minus" in icon else
                    "буллит" if "bullet" in icon else ""
                )
                evs.append({
                    "t": t, "per": int(it["period"]) if str(it.get("period", "")).isdigit() else None,
                    "k": "goal", "s": [int(sc.group(1)), int(sc.group(2))],
                    "p": (tx.get("player") or "").strip(),
                    "a": ", ".join(x for x in (tx.get("player1"), tx.get("player2")) if x).replace("..", "."),
                    **({"sit": sit} if sit else {}),
                })
            elif it.get("type") == "penalty":
                mm = re.search(r"\d+", str(tx.get("descr") or ""))
                evs.append({
                    "t": t, "per": int(it["period"]) if str(it.get("period", "")).isdigit() else None,
                    "k": "pen", "p": (tx.get("player") or "Командный штраф").strip(),
                    "m": int(mm.group(0)) if mm else 2,
                })
        if evs:
            evs.sort(key=lambda e: (_mins(e["t"]), e.get("per") or 0))
            info["events"] = evs
    return info or None


def pen_stats(rec: dict) -> None:
    pens = [e for e in rec.get("events", []) if e["k"] == "pen"]
    if pens and all(e.get("team") for e in pens):
        rec["pen"] = [sum(1 for e in pens if e["team"] == x) for x in (rec["home"], rec["away"])]
        rec["pim"] = [sum(e["m"] for e in pens if e["team"] == x) for x in (rec["home"], rec["away"])]


def overlay(rec: dict, info: dict) -> dict:
    """Накладывает свежие данные из JSON/AJAX (включая периоды, ОТ/Б, статистику и отмены голов)."""
    if "score" in info:
        rec["score"] = info["score"]
        rec.pop("nodata", None)
    if info.get("periods"):
        rec["periods"] = info["periods"]
    if info.get("stats"):
        rec["stats"] = info["stats"]
    if "ot" in info:
        rec["ot"] = info["ot"]
    if "so" in info:
        rec["so"] = info["so"]
    if info.get("time"):
        rec["time"] = info["time"]
    if info.get("arena"):
        rec["arena"] = info["arena"]
    if info.get("att"):
        rec["att"] = info["att"]
    if info.get("events") is not None:
        rec["events"] = info["events"][-40:]
        pen_stats(rec)
    if info.get("played"):
        rec.update(finished=True, live=False, started=True)
        rec["status"] = "Завершён (Б)" if rec.get("so") else "Завершён (ОТ)" if rec.get("ot") else "Матч завершён"
    elif info.get("online") or re.search(r"период|перерыв|овертайм|буллит|идёт|идет", str(info.get("status") or ""), re.I):
        rec.update(live=True, started=True, finished=False)
        if info.get("status"):
            rec["status"] = info["status"]
    return rec


def apply_ajax(rec: dict, raw: str, mid: str, known: list[str]) -> dict | None:
    try:
        data = json.loads(raw)
    except ValueError:
        log.warning("sportmail %s: ajax не JSON (%d байт)", mid, len(raw))
        return None
    info = read_state(data, mid, rec["home"], rec["away"], known)
    if not info:
        return None
    return overlay(dict(rec), info)


def parse_match(html: str, mid: str, known: list[str], today: str) -> dict | None:
    state = state_of(html)
    root = (state or {}).get("page_data") if isinstance(state, dict) else {}
    details = (root or {}).get("details") if isinstance(root, dict) else None
    home = away = date = None

    if isinstance(details, dict) and isinstance(details.get("teams"), list) and len(details["teams"]) == 2:
        home = norm(str(details["teams"][0].get("name") or ""), known)
        away = norm(str(details["teams"][1].get("name") or ""), known)
        dti = (details.get("match_info") or {}).get("datetime") or {}
        raw_dt = str(dti.get("datetime") or "")
        if re.match(r"\d{4}-\d{2}-\d{2}", raw_dt):
            date = raw_dt[:10]

    text, _ = text_of(html)
    if not home or not away:
        names = []
        for m in re.finditer(r'<a[^>]+href="[^"]*/team/\d+/?"[^>]*>(.*?)</a>', html, re.S):
            n = re.sub(r"<[^>]+>", "", m.group(1)).strip()
            if n and n not in names:
                names.append(n)
            if len(names) == 2:
                break
        if len(names) < 2:
            return None
        home, away = norm(names[0], known), norm(names[1], known)
        if not home or not away:
            return None
    if not date:
        dm = re.search(r"(\d{2})\.(\d{2})\.(\d{4})", text)
        date = f"{dm.group(3)}-{dm.group(2)}-{dm.group(1)}" if dm else ""
    if date != today:
        return None

    rec = {
        "id": int(mid), "source": "sportmail", "home": home, "away": away, "date": date,
        "score": [0, 0], "live": False, "started": False, "finished": False, "status": "",
    }
    info = read_state(state, mid, home, away, known) if state else None
    if info:
        overlay(rec, info)
    ajx = ajax_url(html)
    if ajx:
        rec["_ajax"] = ajx
    return rec
