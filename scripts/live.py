"""Живая статистика матчей КХЛ.

Пока идут игры, раз в ~15 секунд качает текстовые трансляции sportmail.ru, разбирает их и публикует
live.json в ветку `live` репозитория (сайт читает его с raw.githubusercontent.com).
Запускается из .github/workflows/live.yml; вне игровых окон завершается сразу."""
import datetime as dt, json, logging, os, re, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stdout)
import live_sm as SM

log = logging.getLogger("live")
ROOT = Path(__file__).resolve().parent.parent
MSK = dt.timezone(dt.timedelta(hours=3))
INTERVAL = int(os.getenv("LIVE_INTERVAL", "12"))        # период обновления, сек
RUN_MIN = int(os.getenv("LIVE_RUN_MIN", "330"))         # максимум работы одного запуска, мин
RESCAN = int(os.getenv("LIVE_RESCAN", "240"))           # как часто искать новые начавшиеся игры, сек
SPAN = int(os.getenv("LIVE_SPAN", "45"))                # сколько id вокруг последнего сыгранного проверяем


def schedule_busy() -> bool:
    """Есть ли по расписанию игра, которая скоро начнётся или идёт (старт −25 мин … +4 ч)."""
    try:
        games = json.loads((ROOT / "site/data/schedule.json").read_text(encoding="utf-8"))["games"]
    except Exception:
        return True                                     # расписания нет — на всякий случай работаем
    now = dt.datetime.now(MSK)
    for g in games:
        try:
            st = dt.datetime.fromisoformat(f"{g['d']}T{g['t']}").replace(tzinfo=MSK)
        except Exception:
            continue
        if st - dt.timedelta(minutes=45) <= now <= st + dt.timedelta(hours=4, minutes=30):
            return True
    return False


def publish(games: list):
    payload = {"updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "games": games}
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    tok, repo = os.getenv("GITHUB_TOKEN"), os.getenv("GITHUB_REPOSITORY")
    if not (tok and repo):                              # локальный запуск: просто файл рядом с сайтом
        if os.getenv("GITHUB_ACTIONS"):
            log.error("НЕТ GITHUB_TOKEN: live.json не публикуется. Добавь в live.yml env: GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}")
        (ROOT / "site/data/live.json").write_text(text, encoding="utf-8")
        return
    d = Path(tempfile.mkdtemp())
    (d / "live.json").write_text(text, encoding="utf-8")

    def git(*a):
        r = subprocess.run(["git", *a], cwd=d, capture_output=True, text=True)
        if r.returncode:
            raise RuntimeError(f"git {a[0]}: {(r.stderr or r.stdout).replace(tok, '***')[:300]}")
    git("init", "-q")
    git("config", "user.name", "github-actions")
    git("config", "user.email", "actions@github.com")
    git("checkout", "-q", "-b", "live")
    git("add", "live.json")
    git("commit", "-q", "-m", "live")
    for attempt in (1, 2, 3):                           # GitHub иногда отвечает 500 — пробуем ещё раз
        try:
            git("push", "-q", "-f", f"https://x-access-token:{tok}@github.com/{repo}.git", "live:live")
            break
        except RuntimeError:
            if attempt == 3:
                raise
            time.sleep(2 * attempt)
    log.info("live.json опубликован в ветку live (%d игр)", len(games))


def sched_times(today: str) -> dict:
    """Время начала по расписанию (МСК): на text.khl.ru время может быть местным по арене."""
    try:
        g = json.loads((ROOT / "site/data/schedule.json").read_text(encoding="utf-8"))["games"]
        return {(x["h"], x["a"]): x["t"] for x in g if x.get("d") == today}
    except Exception:
        return {}


def progress(r: dict) -> tuple:
    """Насколько «далеко» зашла игра по записи: нужно, чтобы устаревшая копия страницы не затирала свежую."""
    m = re.search(r"(\d)-й", r.get("status") or "")
    per = int(m.group(1)) if m else (4 if r.get("status") == "Овертайм" else 0)
    sc = r.get("score") or [0, 0]
    return (1 if r.get("finished") else 0, per, sc[0] + sc[1], len(r.get("events") or []), 1 if r.get("started") else 0)


def keep_newer(old: dict | None, new: dict, from_ajax: bool = False) -> dict:
    """sportmail иногда отдаёт старую версию страницы (CDN): не даём записи откатиться назад."""
    if old:
        po, pn = progress(old), progress(new)
        per_back = pn[1] > 0 and pn[1] < po[1]                    # период сравниваем, только если он известен в новой версии
        if pn[0] < po[0] or pn[2] < po[2] or pn[3] < po[3] or pn[4] < po[4] or per_back:
            if from_ajax and pn[0] >= po[0] and pn[2] >= po[2] and pn[3] >= po[3]:
                return new
            log.info("sportmail %s: пришла устаревшая версия страницы: было %s, пришло %s — оставляю предыдущую", new.get("id"), po, pn)
            return old
    return new


def sm_scan(known, today):
    """Ищет на sportmail.ru матчи КХЛ за сегодня: список ссылок -> страницы матчей (параллельно)."""
    links = []
    for page in ("/hockey-khl/", "/hockey/", "/"):
        try:
            links += [l for l in SM.match_links(SM.get(page)) if l not in links]
        except Exception as e:
            log.warning("sportmail %s: %r", page, e)
        if page == "/hockey-khl/" and len(links) >= 3:
            break
    log.info("sportmail: найдено ссылок на матчи КХЛ: %d", len(links))

    def one(l):
        mid = l.rstrip("/").rsplit("/", 1)[1]
        try:
            rec = SM.parse_match(SM.get(l), mid, known, today)
        except Exception as e:
            log.warning("sportmail %s: %r", l, e)
            return mid, None
        if rec:
            rec["_url"] = l
            if not rec.get("_ajax"):
                rec["_ajax"] = f"{SM.BASE}/ajax{l}"
        return mid, rec

    with ThreadPoolExecutor(max_workers=6) as ex:
        return {mid: rec for mid, rec in ex.map(one, links[:60]) if rec}


def _load_matches_info():
    p = ROOT / "site/data/matches.json"
    try:
        ms = json.loads(p.read_text(encoding="utf-8"))["matches"]
        known = sorted({t for m in ms for t in (m["home"], m["away"])})
        official = {(m["date"], m["home"], m["away"]) for m in ms}
        return known, official, p.stat().st_mtime
    except Exception:
        return [], set(), 0.0


_KHL_STAT_KEYS = ("sog", "fo", "fo_all", "pen", "pim", "pp_goals", "pp_opps", "shg", "blk", "hit")


class _KhlLiveStats:
    """Подтягивает официальную статистику (броски, вбрасывания, удаления, штраф, блоки, силовые, большинство)
    из живых PDF-протоколов khl.ru (не чаще раза в 45 с для идущего матча и один раз для завершённого)."""

    def __init__(self):
        self.enabled = False
        self.P = None
        self.map: dict[tuple[str, str, str], int] = {}
        self.cache: dict[int, tuple[float, bool, dict]] = {}   # gid -> (ts, is_final, stats)
        self.last_scan = 0.0
        try:
            import pypdf  # noqa: F401
            import protocols as P
            self.P = P
            self.enabled = True
        except Exception as e:
            log.info("khl PDF stats отключены (%s) — работаем только со sportmail", e)

    def _parse(self, gid: int) -> dict | None:
        P = self.P
        try:
            data = P.fetch_pdf(gid)
            txt = P.pdf_to_text(data, False)
            rec, _ = P.parse_text(txt, partial=True)
            return rec
        except P.NotFound:
            return None
        except Exception as e:
            log.warning("khl PDF %s: %r", gid, e)
            return None

    def enrich(self, games: list[dict], known: list[str], now: float) -> None:
        if not self.enabled or not games:
            return
        P = self.P
        need_scan = any((g.get("date") or "", g["home"], g["away"]) not in self.map for g in games)
        if need_scan and now - self.last_scan >= 180:
            self.last_scan = now
            try:
                gstore = P.load_games()
                have = {int(k) for k, r in gstore.items() if not r.get("bad")}
                anchor = P._anchor_id(have)
                cands = [g for g in range(anchor + 1, anchor + 22) if g not in have and g not in self.map.values()]
                with ThreadPoolExecutor(max_workers=6) as ex:
                    for gid, rec in zip(cands, ex.map(self._parse, cands)):
                        if not rec:
                            continue
                        h = SM.norm(rec["home"], known) or rec["home"]
                        a = SM.norm(rec["away"], known) or rec["away"]
                        key = (rec["date"], h, a)
                        self.map[key] = gid
                        stats = {k: rec[k] for k in _KHL_STAT_KEYS if rec.get(k) is not None}
                        self.cache[gid] = (now, bool(rec.get("fin")), stats)
                log.info("khl PDF stats: найдено протоколов сегодняшних матчей: %d", len(self.map))
            except Exception as e:
                log.warning("khl PDF scan: %r", e)

        to_fetch = []
        for g in games:
            key = (g.get("date") or "", g["home"], g["away"])
            gid = self.map.get(key)
            if not gid:
                continue
            cached = self.cache.get(gid)
            if cached:
                ts, is_final, _ = cached
                if is_final or (not g.get("live") and now - ts < 180) or (now - ts < 45):
                    continue
            to_fetch.append(gid)
        if to_fetch:
            with ThreadPoolExecutor(max_workers=4) as ex:
                for gid, rec in zip(to_fetch, ex.map(self._parse, to_fetch)):
                    if rec:
                        stats = {k: rec[k] for k in _KHL_STAT_KEYS if rec.get(k) is not None}
                        self.cache[gid] = (now, bool(rec.get("fin")), stats)

        for g in games:
            gid = self.map.get((g.get("date") or "", g["home"], g["away"]))
            if not gid or gid not in self.cache:
                continue
            _, _, stats = self.cache[gid]
            for k, v in stats.items():
                if v is not None:
                    g[k] = v


def main():
    log.info("live.py v5: ajax + keep finished games until official protocol")
    if not schedule_busy():
        log.info("по расписанию сейчас игр нет — выходим")
        return
    known, official, matches_mtime = _load_matches_info()
    khl_stats = _KhlLiveStats()
    deadline = time.time() + RUN_MIN * 60
    sm: dict[str, dict] = {}
    next_scan, idle, last_sig, last_pub = 0.0, 0, None, 0.0
    chg: dict = {}                                      # когда запись игры реально менялась в последний раз
    out: list[dict] = []

    ajax_ok = [0]

    def refresh(item):
        mid, rec = item
        if rec.get("_ajax"):                           # то, что страница сама опрашивает каждые 10 с (HTML кэшируется CDN)
            try:
                ref = rec["_url"] if str(rec["_url"]).startswith("http") else SM.BASE + rec["_url"]
                raw = SM.get(rec["_ajax"], {"X-Requested-With": "XMLHttpRequest", "Referer": ref,
                                            "Accept": "application/json, text/plain, */*"})
                new = SM.apply_ajax(rec, raw, mid, known)
                if new:
                    ajax_ok[0] += 1
                    return mid, keep_newer(rec, new, from_ajax=True)
            except Exception as e:
                log.warning("sportmail %s: ajax %r", mid, e)
        try:
            new = SM.parse_match(SM.get(rec["_url"]), mid, known, today)
        except Exception as e:
            log.warning("sportmail %s: %r", mid, e)
            return mid, rec
        if not new:
            return mid, rec
        new["_url"] = rec["_url"]
        return mid, keep_newer(rec, new)

    while time.time() < deadline:
        t0 = time.time()
        today = dt.datetime.now(MSK).date().isoformat()
        try:
            mp = ROOT / "site/data/matches.json"
            if mp.exists() and mp.stat().st_mtime != matches_mtime:
                known, official, matches_mtime = _load_matches_info()
            if t0 >= next_scan:                         # раз в несколько минут ищем новые и уже завершившиеся матчи дня
                need_ajax = []
                for mid, rec in sm_scan(known, today).items():
                    key_off = (rec.get("date") or today, rec["home"], rec["away"])
                    if rec["live"] or (rec["finished"] and key_off not in official):
                        merged = keep_newer(sm.get(mid), rec)
                        sm[mid] = merged
                        if merged["live"] or not merged.get("events"):
                            need_ajax.append((mid, merged))
                if need_ajax:                           # сразу дотягиваем события через AJAX для идущих и завершённых матчей без событий
                    with ThreadPoolExecutor(max_workers=8) as ex:
                        for mid, rec in ex.map(refresh, need_ajax):
                            sm[mid] = rec
                next_scan = t0 + RESCAN
            else:                                       # идущие матчи (и завершённые без событий) обновляем параллельно
                live_items = [(m, r) for m, r in sm.items() if r["live"] or (r.get("finished") and not r.get("events"))]
                with ThreadPoolExecutor(max_workers=8) as ex:
                    for mid, rec in ex.map(refresh, live_items):
                        sm[mid] = rec
        except Exception as e:
            log.warning("цикл не удался: %r", e)
        for key, rec in list(sm.items()):
            key_off = (rec.get("date") or today, rec["home"], rec["away"])
            if not rec["live"] and (key_off in official or (rec.get("date") and rec["date"] < today)):
                sm.pop(key)
        out = sorted((dict(r) for r in sm.values()), key=lambda r: (r.get("time") or "", str(r["id"])))
        khl_stats.enrich(out, known, t0)
        for g in out:
            for k in [k for k in g if k.startswith("_")]:
                g.pop(k)
        stt = sched_times(today)
        for g in out:
            if (g["home"], g["away"]) in stt:
                g["time"] = stt[(g["home"], g["away"])]
        for g in out:
            body = json.dumps({k: v for k, v in g.items() if k != "changed"}, sort_keys=True, ensure_ascii=False)
            pair = (g["home"], g["away"])
            if pair not in chg or chg[pair][0] != body:
                chg[pair] = (body, dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"))
            g["changed"] = chg[pair][1]
        busy = any(g.get("live") for g in out)
        sig = json.dumps(out, sort_keys=True, ensure_ascii=False)
        # публикуем при изменениях, а пока идут игры — ещё и раз в минуту, чтобы «Данные на…» не застывало
        if sig != last_sig or (busy and t0 - last_pub >= 60):
            try:
                publish(out)
                last_sig, last_pub = sig, t0
            except Exception as e:
                log.warning("публикация не удалась: %r", e)
        log.info("идёт игр: %d, в live.json: %d, цикл %.1f с, ajax-ответов: %d", sum(1 for g in out if g.get("live")), len(out), time.time() - t0, ajax_ok[0])
        ajax_ok[0] = 0
        idle = 0 if (busy or schedule_busy()) else idle + 1
        if idle >= 3:
            break
        time.sleep(max(1, INTERVAL - (time.time() - t0)))
    # Сохраняем уже завершённые матчи сегодняшнего дня, пока их протоколы не попадут в matches.json
    publish(out)


if __name__ == "__main__":
    main()
