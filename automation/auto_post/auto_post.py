#!/usr/bin/env python3
"""로운 하루 한 번 자동 업로드.

아이폰 사진 → iCloud 사진 → 이 맥의 사진 보관함 → (이 스크립트) 오늘 찍은 사진 중 3~5장 고르기
→ 로운 POST /api/auto-post (서버가 해시태그만 달아서 게시) → 컨트롤 타워 앱 푸시.

- 사진 고르기: 애플 사진 앱의 미적 점수로 후보 12장 → claude -p 가 썸네일을 보고 3~5장 선택.
  타워 게이트가 "넘겨"면(ROUN_AUTOPOST_NO_AI=1) 모델 없이 점수 상위 4장.
- 같은 날짜는 한 번만 올린다(state 파일). --date 로 지난 날짜를 다시 돌릴 수 있다.
- 설정: ~/.slstudio/roun_autopost.json  {"token": "rap_...", "base_url": "https://roun.sl-studio.dev",
  "child_ids": [], "prefer_persons": [], "hour_cutoff": null}
- 사진 보관함은 /usr/bin/python3 로 Photos.sqlite 를 직접 읽는다(osxphotos 없음, README 참고).
"""
import argparse
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
from pathlib import Path

HOME = Path.home()
CONFIG = HOME / ".slstudio" / "roun_autopost.json"
STATE = HOME / ".slstudio" / "roun_autopost_state.json"
TOWER_DIR = HOME / ".slstudio" / "tower"

MIN_PICK, MAX_PICK, FALLBACK_PICK = 3, 5, 4
LOOKBACK_DAYS = 3  # iCloud 가 늦게 올라와도 찍은 날짜 그대로 그날 글로 올리려고 지난 3일을 매번 다시 본다
MAX_CANDIDATES = 12
MAX_LATE_ADD = 2  # 이미 올린 날에 늦게 온 사진은 한 번에 최대 2장까지 더함
MAX_LATE_TOTAL = 4  # 한 글에 늦게 더하는 사진은 모두 합쳐 최대 4장
BURST_SECONDS = 20  # 20초 안에 연달아 찍은 건 같은 장면으로 보고 점수 높은 한 장만 후보로


def log(msg):
    print(f"{dt.datetime.now():%m-%d %H:%M:%S} {msg}", flush=True)


def load_json(path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def push(title, body, level="info"):
    """컨트롤 타워 앱으로 폰 푸시. 실패해도 업로드는 이미 끝났으니 로그만."""
    try:
        sys.path.insert(0, str(TOWER_DIR))
        import cloud  # type: ignore

        if cloud.push(title, body, level):
            return
    except Exception as e:  # noqa: BLE001
        log(f"push 실패: {e}")
    # 타워 앱이 안 되면 kalshi ntfy 경로(타워와 같은 백업 경로)
    ntfy = HOME / "SLStudio" / "kalshi" / "notify_push.sh"
    if ntfy.exists():
        subprocess.run([str(ntfy), title, body], timeout=30, check=False)


LIBRARY = HOME / "Pictures" / "Photos Library.photoslibrary"
APPLE_EPOCH = 978307200  # Photos.sqlite 의 날짜는 2001-01-01 UTC 기준 초
_DB = None


class Photo:
    def __init__(self, uuid_, date, original_filename, path, score):
        self.uuid, self.date, self.original_filename, self.path, self.score = uuid_, date, original_filename, path, score


def photos_db():
    """사진 보관함 DB 를 임시 폴더로 복사해서 연다(사진 앱이 쓰는 중이라 원본은 건드리지 않음).

    osxphotos 를 안 쓰는 이유: 이 맥의 python.org 파이썬은 앱 번들이라 전체 디스크 접근 권한이 따로 걸려
    launchd 에서 사진 보관함을 못 연다. 권한이 통하는 /usr/bin/python3(3.9, 표준 라이브러리만)로 직접 읽는다.
    """
    global _DB
    if _DB is None:
        import sqlite3

        tmp = Path(tempfile.mkdtemp(prefix="roun-photosdb-"))
        for suffix in ("", "-wal", "-shm"):
            src = LIBRARY / "database" / f"Photos.sqlite{suffix}"
            if src.exists():
                shutil.copy(src, tmp / f"P.sqlite{suffix}")
        _DB = sqlite3.connect(str(tmp / "P.sqlite"))
        import atexit

        atexit.register(shutil.rmtree, tmp, True)
    return _DB


def persons_by_asset(db, pks):
    """사진 앱 '사람' 이름 (스키마가 바뀌었으면 조용히 빈 값)."""
    if not pks:
        return {}
    marks = ",".join("?" * len(pks))
    for asset_col in ("ZASSETFORFACE", "ZASSET"):
        try:
            rows = db.execute(
                f"select f.{asset_col}, coalesce(nullif(p.ZFULLNAME,''), p.ZDISPLAYNAME) from ZDETECTEDFACE f "
                f"join ZPERSON p on p.Z_PK = f.ZPERSONFORFACE where f.{asset_col} in ({marks})", pks).fetchall()
        except Exception:  # noqa: BLE001
            continue
        out = {}
        for pk, name in rows:
            if name:
                out.setdefault(pk, set()).add(name)
        return out
    return {}


def local_file(directory, filename, uuid_):
    """원본이 맥에 있으면 원본, 아니면(맥 저장공간 최적화) 가장 큰 미리보기 파일."""
    orig = LIBRARY / "originals" / (directory or "") / (filename or "")
    if filename and orig.exists():
        return str(orig)
    found = []
    for der in (LIBRARY / "resources" / "derivatives" / (directory or uuid_[0]),
                LIBRARY / "resources" / "derivatives" / "masters" / (directory or uuid_[0])):
        if der.exists():
            found += [f for f in der.glob(f"{uuid_}*") if f.suffix.lower() in (".jpeg", ".jpg", ".heic")]
    return str(max(found, key=lambda f: f.stat().st_size)) if found else None


def todays_photos(day, prefer_persons):
    db = photos_db()
    start = dt.datetime.combine(day, dt.time.min).astimezone()
    end = start + dt.timedelta(days=1)
    rows = db.execute(
        """select a.Z_PK, a.ZUUID, a.ZDATECREATED, a.ZDIRECTORY, a.ZFILENAME,
                  coalesce(a.ZOVERALLAESTHETICSCORE, 0), b.ZORIGINALFILENAME
           from ZASSET a left join ZADDITIONALASSETATTRIBUTES b on b.ZASSET = a.Z_PK
           where a.ZKIND = 0 and a.ZTRASHEDSTATE = 0 and a.ZHIDDEN = 0
             and coalesce(a.ZISDETECTEDSCREENSHOT, 0) = 0
             and a.ZDATECREATED >= ? and a.ZDATECREATED < ?
           order by a.ZDATECREATED""",
        (start.timestamp() - APPLE_EPOCH, end.timestamp() - APPLE_EPOCH),
    ).fetchall()
    persons = persons_by_asset(db, [r[0] for r in rows]) if prefer_persons else {}

    photos, missing = [], 0
    for pk, uuid_, created, directory, filename, score, orig_name in rows:
        name = orig_name or filename or ""
        if name.lower().endswith(".png"):  # 화면 캡처·저장한 이미지
            continue
        path = local_file(directory, filename, uuid_)
        if not path:
            missing += 1
            continue
        if prefer_persons and persons.get(pk, set()) & set(prefer_persons):
            score += 1.0  # 아이 얼굴이 인식된 사진을 앞으로
        date = dt.datetime.fromtimestamp(created + APPLE_EPOCH).astimezone()
        photos.append((Photo(uuid_, date, name, path, score), score))
    if missing:
        log(f"{day}: 맥에 파일이 아직 없는 사진 {missing}장 (iCloud 에서 내려받는 중일 수 있음)")

    # 연사/연속 촬영 묶기
    groups, last = [], None
    for p, s in photos:
        if last and (p.date - last).total_seconds() <= BURST_SECONDS:
            groups[-1].append((p, s))
        else:
            groups.append([(p, s)])
        last = p.date
    best = [max(g, key=lambda t: t[1]) for g in groups]
    best.sort(key=lambda t: t[1], reverse=True)
    return best


def source_path(photo, workdir):
    return photo.path


def to_jpeg(src, dst, max_side, quality):
    subprocess.run(
        ["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", str(quality), "-Z", str(max_side),
         src, "--out", str(dst)],
        check=True, capture_output=True, timeout=120,
    )
    return dst


def tower_allows():
    """컨트롤 타워 예산 게이트. 타워가 없거나 고장이면 진행(fail-open)."""
    gate = TOWER_DIR / "gate"
    if not os.access(str(gate), os.X_OK):
        return True
    try:
        return subprocess.run([str(gate), "roun_autopost"], timeout=60).returncode == 0
    except Exception:  # noqa: BLE001
        return True


def api_get(cfg, path):
    req = urllib.request.Request(cfg.get("base_url", "https://roun.sl-studio.dev").rstrip("/") + path,
                                 headers={"authorization": f"Bearer {cfg['token']}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def ai_pick(thumbs, day):
    """claude -p 가 썸네일을 보고 3~5장 고르기. 실패하면 None."""
    if os.environ.get("ROUN_AUTOPOST_NO_AI") == "1":
        log("타워 게이트: 넘김 → 모델 없이 점수 순")
        return None
    if os.environ.get("ROUN_AUTOPOST_REGATE") == "1" and not tower_allows():
        log("타워 게이트(밀린 작업 중 재확인): 넘김 → 모델 없이 점수 순")
        return None
    listing = "\n".join(f"{i}: {t}" for i, t in enumerate(thumbs))
    prompt = (
        f"아기 성장 일기 앱에 {day} 하루치 사진을 올리려고 해. 아래 후보 사진 파일을 Read 로 하나씩 다 보고, "
        f"그날을 가장 잘 남기는 {MIN_PICK}~{MAX_PICK}장을 골라. 기준: 아이 얼굴·표정이 잘 보이는 것, 초점이 맞은 것, "
        f"서로 겹치지 않는 장면, 그날 있었던 일이 드러나는 것. 흐린 사진·영수증·문서·음식만 찍은 사진·비슷한 중복은 빼. "
        f"후보가 {MIN_PICK}장보다 적으면 쓸 만한 것만.\n\n{listing}\n\n"
        f'마지막 줄에 JSON 한 줄만: {{"picks": [번호, ...]}}'
    )
    picks = ask_claude(prompt, "picks", len(thumbs), Path(thumbs[0]).parent)
    return picks[:MAX_PICK] if picks else None


def ai_pick_late(existing, new, day):
    """이미 올린 그날 글(existing 썸네일)에 늦게 들어온 사진(new) 중 더할 만한 것 0~MAX_LATE_ADD 장. 모르면 None."""
    if os.environ.get("ROUN_AUTOPOST_NO_AI") == "1":
        return None
    listing = "\n".join(f"이미 올림: {t}" for t in existing) + "\n\n" + "\n".join(f"{i}: {t}" for i, t in enumerate(new))
    prompt = (
        f"아기 성장 일기 앱에 {day} 글을 이미 올렸는데, 그날 찍은 사진이 늦게 더 들어왔어(저녁 늦게 찍었거나 iCloud 가 늦음). "
        f"'이미 올림' 사진과 번호 붙은 새 사진을 Read 로 다 보고, 새 사진 중 그날 글에 더할 가치가 있는 것만 골라 "
        f"(최대 {MAX_LATE_ADD}장). 이미 올린 것과 다른 장면이고, 아이가 잘 보이고, 초점이 맞은 것만. 비슷하거나 애매하면 고르지 마. "
        f"하나도 없으면 빈 목록.\n\n{listing}\n\n"
        f'마지막 줄에 JSON 한 줄만: {{"add": [번호, ...]}}'
    )
    picks = ask_claude(prompt, "add", len(new), Path(new[0]).parent, allow_empty=True)
    return None if picks is None else picks[:MAX_LATE_ADD]


def ask_claude(prompt, key, n, cwd, allow_empty=False):
    """claude -p 를 불러 마지막 JSON 의 key 목록(0..n-1 번호)을 받는다. 실패하면 None."""
    claude = shutil.which("claude") or str(HOME / ".npm-global" / "bin" / "claude")
    try:
        r = subprocess.run(
            ["perl", "-e", "alarm shift; exec @ARGV", "600", claude, "-p", prompt, "--model", "sonnet",
             "--tools", "Read", "--allowedTools", "Read", "--no-session-persistence"],
            capture_output=True, text=True, timeout=660, cwd=str(cwd),
        )
        m = re.findall(r"\{[^{}]*\"" + key + r"\"[^{}]*\}", r.stdout)
        if not m:
            log(f"claude 응답에 {key} 없음: {r.stdout[-300:]} {r.stderr[-300:]}")
            return None
        picks = [i for i in json.loads(m[-1])[key] if isinstance(i, int) and 0 <= i < n]
        picks = list(dict.fromkeys(picks))
        return picks if (picks or allow_empty) else None
    except Exception as e:  # noqa: BLE001
        log(f"claude 실패: {e}")
        return None


def post(cfg, files, day, append_to=None):
    boundary = uuid.uuid4().hex
    parts = []

    def field(name, value):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())

    field("entryDate", day.isoformat())
    if append_to:
        field("appendTo", str(append_to))  # 이미 올린 그날 글에 사진 더하기
    if os.environ.get("ROUN_AUTOPOST_QUIET") == "1":
        field("notify", "0")  # 밀린 날 채우기: 가족 푸시 30번 대신 끝에 요약 한 번
    if cfg.get("child_ids"):
        field("childIds", ",".join(str(i) for i in cfg["child_ids"]))
    for f in files:
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="photos"; filename="{Path(f).name}"\r\n'
            f"Content-Type: image/jpeg\r\n\r\n".encode() + Path(f).read_bytes() + b"\r\n"
        )
    parts.append(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(
        cfg.get("base_url", "https://roun.sl-studio.dev").rstrip("/") + "/api/auto-post",
        data=b"".join(parts), method="POST",
        headers={"authorization": f"Bearer {cfg['token']}",
                 "content-type": f"multipart/form-data; boundary={boundary}"},
    )
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.loads(r.read())


def process_day(day, cfg, state, args, final):
    """하루치 처리. 올렸으면 서버 응답, 아니면 None.

    iCloud 가 하루이틀 늦게 올라와도 사진의 찍은 날짜는 그대로라, 지난 LOOKBACK_DAYS 일을 매번 다시 본다.
    아직 사진이 MIN_PICK 장보다 적으면 더 올라오길 기다렸다가(final=마지막 기회인 날에만) 있는 만큼 올린다.
    """
    ranked = todays_photos(day, cfg.get("prefer_persons") or [])
    log(f"{day}: 후보 {len(ranked)}장")
    if not ranked:
        return None
    if len(ranked) < MIN_PICK and not final and not args.date:
        log(f"{day}: {len(ranked)}장뿐 → iCloud 에서 더 올라오길 기다림")
        return None

    workdir = Path(tempfile.mkdtemp(prefix="roun-autopost-"))
    try:
        cands = []  # (photo, full_jpeg, thumb)
        for i, (p, _s) in enumerate(ranked[:MAX_CANDIDATES]):
            src = source_path(p, workdir)
            if not src:
                continue
            try:
                full = to_jpeg(src, workdir / f"full_{i}.jpg", 1600, 80)  # 5장 합쳐 Vercel 4.5MB 본문 한도 안
                thumb = to_jpeg(src, workdir / f"thumb_{len(cands)}.jpg", 640, 70)
            except subprocess.CalledProcessError as e:
                log(f"{p.uuid} 변환 실패: {e.stderr[-200:] if e.stderr else e}")
                continue
            cands.append((p, full, thumb))
        if not cands:
            log(f"{day}: 변환된 후보 없음")
            return None

        if len(cands) <= MIN_PICK:
            picks = list(range(len(cands)))
        else:
            picks = ai_pick([str(c[2]) for c in cands], day) or list(range(min(FALLBACK_PICK, len(cands))))
        # 올리는 순서는 찍은 시간 순
        chosen = sorted((cands[i] for i in picks), key=lambda c: c[0].date)
        log(f"{day} 선택: " + ", ".join(f"{c[0].original_filename}" for c in chosen))
        if args.dry_run:
            print(json.dumps({"date": day.isoformat(), "picks": [c[0].original_filename for c in chosen],
                              "files": [str(c[1]) for c in chosen]}, ensure_ascii=False))
            workdir = None  # 확인할 수 있게 남김
            return None

        res = post(cfg, [c[1] for c in chosen], day)
        log(f"{day} 게시 완료: {res}")
        state["posted"][day.isoformat()] = {"entryId": res.get("entryId"), "photos": res.get("photos"),
                                            "uuids": [c[0].uuid for c in chosen],
                                            "seen": [p.uuid for p, _ in ranked]}
        STATE.write_text(json.dumps(state, ensure_ascii=False, indent=1))
        return res
    finally:
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)


def add_late_photos(day, cfg, state, args):
    """이미 올린 날에 그 뒤로 들어온 사진(밤 9시 이후 촬영, iCloud 지각)을 보고, 더할 만하면 그 글에 추가."""
    rec = state["posted"][day.isoformat()]
    ranked = todays_photos(day, cfg.get("prefer_persons") or [])
    if "seen" not in rec:  # 이 기능 전에 올린 날: 지금 있는 걸 본 것으로 치고 다음부터 비교
        if not args.dry_run:
            rec["seen"] = [p.uuid for p, _ in ranked]
            STATE.write_text(json.dumps(state, ensure_ascii=False, indent=1))
        return None
    seen = set(rec["seen"])
    new = [(p, s) for p, s in ranked if p.uuid not in seen]
    if not new:
        return None
    if rec.get("late_added", 0) >= MAX_LATE_TOTAL or not rec.get("entryId"):
        if not args.dry_run:
            rec["seen"] = sorted(seen | {p.uuid for p, _ in new})
            STATE.write_text(json.dumps(state, ensure_ascii=False, indent=1))
        return None
    log(f"{day}: 올린 뒤 새로 들어온 사진 {len(new)}장 → 더할지 보기")
    existing = [p for p, _ in ranked if p.uuid in set(rec.get("uuids", []))]
    workdir = Path(tempfile.mkdtemp(prefix="roun-autopost-late-"))
    try:
        ex_thumbs = [str(to_jpeg(p.path, workdir / f"old_{i}.jpg", 640, 70)) for i, p in enumerate(existing[:MAX_PICK])]
        cands = []
        for i, (p, _s) in enumerate(new[:8]):
            try:
                cands.append((p, to_jpeg(p.path, workdir / f"full_{i}.jpg", 1600, 80),
                              to_jpeg(p.path, workdir / f"new_{len(cands)}.jpg", 640, 70)))
            except subprocess.CalledProcessError:
                continue
        if not cands:
            return None
        picks = ai_pick_late(ex_thumbs, [str(c[2]) for c in cands], day)
        if picks is None:
            log(f"{day}: AI 판단 못 함 → 다음 차례에 다시")
            return None  # seen 갱신 안 함: 다음 차례에 다시 본다
        room = MAX_LATE_TOTAL - rec.get("late_added", 0)
        chosen = [cands[i] for i in picks][:room]
        res = None
        if chosen and not args.dry_run:
            res = post(cfg, [str(c[1]) for c in chosen], day, append_to=rec["entryId"])
            rec["late_added"] = rec.get("late_added", 0) + (res.get("added") or 0)
            rec["uuids"] = rec.get("uuids", []) + [c[0].uuid for c in chosen]
            log(f"{day}: 늦게 온 사진 {res.get('added')}장 추가")
        elif chosen:
            log(f"{day} (미리보기) 더할 사진: " + ", ".join(c[0].original_filename for c in chosen))
        else:
            log(f"{day}: 늦게 온 사진 중 더할 만한 것 없음")
        if not args.dry_run:
            rec["seen"] = sorted(seen | {p.uuid for p, _ in new})
            STATE.write_text(json.dumps(state, ensure_ascii=False, indent=1))
        return res
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="YYYY-MM-DD 그 날짜 하나만 (기본: 오늘 포함 지난 LOOKBACK_DAYS 일)")
    ap.add_argument("--dry-run", action="store_true", help="고르기까지만, 올리지 않음")
    ap.add_argument("--force", action="store_true", help="이미 올린 날짜도 다시")
    ap.add_argument("--catch-up", action="store_true",
                    help="로운의 마지막 글 다음 날부터 오늘까지 밀린 날을 전부 (사진 있는 날만)")
    ap.add_argument("--since", help="--catch-up 시작 날짜를 직접 (YYYY-MM-DD)")
    args = ap.parse_args()

    cfg = load_json(CONFIG, {})
    state = load_json(STATE, {"posted": {}})
    if not cfg.get("token") and not args.dry_run:
        log(f"토큰 없음: {CONFIG} 에 token 을 넣어 주세요 (로운 설정 → Daily auto-post)")
        push("🌱 로운 자동 업로드", "토큰이 아직 없어요. 설정이 필요해요.", "warn")
        return 2

    today = dt.date.today()
    lookback = int(cfg.get("lookback_days", LOOKBACK_DAYS))
    info = {}
    if cfg.get("token"):
        try:
            info = api_get(cfg, "/api/auto-post")
        except Exception as e:  # noqa: BLE001
            log(f"로운 글 날짜 조회 실패(계속 진행): {e}")
    already = set(info.get("entryDates") or [])
    if args.date:
        days = [dt.date.fromisoformat(args.date)]
    elif args.catch_up or args.since:
        if args.since:
            start = dt.date.fromisoformat(args.since)
        else:
            last = info.get("lastEntryDate")
            if not last:
                log("로운에 글이 하나도 없어 시작 날짜를 모름 → --since 로 지정해 주세요")
                return 2
            start = dt.date.fromisoformat(last) + dt.timedelta(days=1)
            log(f"마지막 글 {last} → {start} 부터 밀린 작업")
        days = [start + dt.timedelta(days=n) for n in range((today - start).days + 1)]
        os.environ["ROUN_AUTOPOST_QUIET"] = "1"
        os.environ["ROUN_AUTOPOST_REGATE"] = "1"  # 오래 도니까 claude 부르기 전마다 타워에 다시 묻기
    else:
        days = [today - dt.timedelta(days=n) for n in range(lookback, -1, -1)]  # 오래된 날부터

    posted, late = [], []
    for day in days:
        if day.isoformat() in state["posted"] and not args.force:
            if (today - day).days <= lookback:
                try:
                    res = add_late_photos(day, cfg, state, args)
                    if res and res.get("added"):
                        late.append((day, res))
                except Exception as e:  # noqa: BLE001
                    log(f"{day} 늦은 사진 확인 실패: {e}")
            continue
        # 사람이 직접 쓴 글이 있는 날도 자동 글은 따로 하루 한 번 올린다(2026-12-27 사용자 지시).
        # 건너뛰고 싶으면 설정에 "skip_days_with_posts": true
        if cfg.get("skip_days_with_posts") and day.isoformat() in already and not args.force:
            log(f"{day}: 로운에 이미 그날 글이 있어 건너뜀")
            continue
        final = (today - day).days >= lookback  # 이 날짜를 보는 마지막 차례
        try:
            res = process_day(day, cfg, state, args, final)
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:300]
            log(f"{day} 업로드 실패 {e.code}: {body}")
            push("🌱 로운 자동 업로드 실패", f"{day} · {e.code}: {body[:120]}", "warn")
            return 4
        except Exception as e:  # noqa: BLE001
            log(f"{day} 처리 실패(사진 보관함 권한?): {e}")
            if not args.dry_run:
                push("🌱 로운 자동 업로드", "맥 사진 보관함을 못 읽었어요 (전체 디스크 접근 권한 확인).", "warn")
            return 3
        if res:
            posted.append((day, res))

    if posted and (args.catch_up or args.since) and len(posted) > 3:
        first, last = posted[0][0], posted[-1][0]
        n_photos = sum(r.get("photos") or 0 for _, r in posted)
        push("🌱 로운 밀린 사진 올렸어요",
             f"{first.month}/{first.day}~{last.month}/{last.day} 중 {len(posted)}일, 사진 {n_photos}장 — 문구를 써 주세요")
    elif posted or late:
        lines = []
        for day, res in posted:
            label = "오늘" if day == today else f"{day.month}/{day.day}"
            tags = " ".join(res.get("hashtags") or [])
            lines.append(f"{label} {res.get('photos')}장{(' ' + tags) if tags else ''}")
        for day, res in late:
            lines.append(f"{day.month}/{day.day} 글에 늦게 온 사진 {res.get('added')}장 추가")
        title = ("🌱 로운 오늘 사진 올렸어요" if posted and posted[-1][0] == today and len(posted) == 1 and not late
                 else "🌱 로운 사진 올렸어요")
        push(title, " · ".join(lines) + (" — 문구를 써 주세요" if posted else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
