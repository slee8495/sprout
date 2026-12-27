#!/usr/bin/env python3
"""로운 하루 한 번 자동 업로드.

아이폰 사진 → iCloud 사진 → 이 맥의 사진 보관함 → (이 스크립트) 오늘 찍은 사진 중 3~5장 고르기
→ 로운 POST /api/auto-post (서버가 해시태그만 달아서 게시) → 컨트롤 타워 앱 푸시.

- 사진 고르기: 애플 사진 앱의 미적 점수로 후보 12장 → claude -p 가 썸네일을 보고 3~5장 선택.
  타워 게이트가 "넘겨"면(ROUN_AUTOPOST_NO_AI=1) 모델 없이 점수 상위 4장.
- 같은 날짜는 한 번만 올린다(state 파일). --date 로 지난 날짜를 다시 돌릴 수 있다.
- 설정: ~/.slstudio/roun_autopost.json  {"token": "rap_...", "base_url": "https://roun.sl-studio.dev",
  "child_ids": [], "prefer_persons": [], "hour_cutoff": null}
- 맥 사진 보관함을 읽으려면 launchd 가 실행하는 파이썬에 '전체 디스크 접근 권한'이 있어야 한다(README).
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


def todays_photos(day, prefer_persons):
    import osxphotos  # 지연 import: 권한 없으면 여기서 실패

    db = osxphotos.PhotosDB()
    start = dt.datetime.combine(day, dt.time.min).astimezone()
    end = start + dt.timedelta(days=1)
    photos = []
    for p in db.photos(from_date=start, to_date=end, images=True, movies=False):
        if p.hidden or p.intrash or p.screenshot or p.shared:
            continue
        if p.burst and not p.burst_key:
            continue
        if getattr(p, "screen_recording", False):
            continue
        score = (p.score.overall if p.score else 0.0) or 0.0
        if prefer_persons and any(n in prefer_persons for n in (p.persons or [])):
            score += 1.0  # 아이 얼굴이 인식된 사진을 앞으로
        photos.append((p, score))
    photos.sort(key=lambda t: t[0].date)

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
    """원본이 맥에 있으면 원본, 아니면(맥 저장공간 최적화) 가장 큰 미리보기 파일."""
    if photo.path and Path(photo.path).exists():
        return photo.path
    for d in photo.path_derivatives or []:
        if Path(d).exists():
            return d
    # 마지막 수단: 사진 앱에 내보내기를 시켜 iCloud 에서 받아 오기
    try:
        out = photo.export(str(workdir), use_photos_export=True, timeout=120)
        if out:
            return out[0]
    except Exception as e:  # noqa: BLE001
        log(f"{photo.uuid} 내보내기 실패: {e}")
    return None


def to_jpeg(src, dst, max_side, quality):
    subprocess.run(
        ["/usr/bin/sips", "-s", "format", "jpeg", "-s", "formatOptions", str(quality), "-Z", str(max_side),
         src, "--out", str(dst)],
        check=True, capture_output=True, timeout=120,
    )
    return dst


def ai_pick(thumbs, day):
    """claude -p 가 썸네일을 보고 3~5장 고르기. 실패하면 None."""
    if os.environ.get("ROUN_AUTOPOST_NO_AI") == "1":
        log("타워 게이트: 넘김 → 모델 없이 점수 순")
        return None
    claude = shutil.which("claude") or str(HOME / ".npm-global" / "bin" / "claude")
    listing = "\n".join(f"{i}: {t}" for i, t in enumerate(thumbs))
    prompt = (
        f"아기 성장 일기 앱에 {day} 하루치 사진을 올리려고 해. 아래 후보 사진 파일을 Read 로 하나씩 다 보고, "
        f"그날을 가장 잘 남기는 {MIN_PICK}~{MAX_PICK}장을 골라. 기준: 아이 얼굴·표정이 잘 보이는 것, 초점이 맞은 것, "
        f"서로 겹치지 않는 장면, 그날 있었던 일이 드러나는 것. 흐린 사진·영수증·문서·음식만 찍은 사진·비슷한 중복은 빼. "
        f"후보가 {MIN_PICK}장보다 적으면 쓸 만한 것만.\n\n{listing}\n\n"
        f'마지막 줄에 JSON 한 줄만: {{"picks": [번호, ...]}}'
    )
    try:
        r = subprocess.run(
            ["perl", "-e", "alarm shift; exec @ARGV", "600", claude, "-p", prompt, "--model", "sonnet",
             "--tools", "Read", "--allowedTools", "Read", "--no-session-persistence"],
            capture_output=True, text=True, timeout=660, cwd=str(Path(thumbs[0]).parent),
        )
        m = re.findall(r"\{[^{}]*\"picks\"[^{}]*\}", r.stdout)
        if not m:
            log(f"claude 응답에 picks 없음: {r.stdout[-300:]} {r.stderr[-300:]}")
            return None
        picks = [i for i in json.loads(m[-1])["picks"] if isinstance(i, int) and 0 <= i < len(thumbs)]
        picks = list(dict.fromkeys(picks))[:MAX_PICK]
        return picks or None
    except Exception as e:  # noqa: BLE001
        log(f"claude 선택 실패: {e}")
        return None


def post(cfg, files, day):
    boundary = uuid.uuid4().hex
    parts = []

    def field(name, value):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())

    field("entryDate", day.isoformat())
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
                                            "uuids": [c[0].uuid for c in chosen]}
        STATE.write_text(json.dumps(state, ensure_ascii=False, indent=1))
        return res
    finally:
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="YYYY-MM-DD 그 날짜 하나만 (기본: 오늘 포함 지난 LOOKBACK_DAYS 일)")
    ap.add_argument("--dry-run", action="store_true", help="고르기까지만, 올리지 않음")
    ap.add_argument("--force", action="store_true", help="이미 올린 날짜도 다시")
    args = ap.parse_args()

    cfg = load_json(CONFIG, {})
    state = load_json(STATE, {"posted": {}})
    if not cfg.get("token") and not args.dry_run:
        log(f"토큰 없음: {CONFIG} 에 token 을 넣어 주세요 (로운 설정 → Daily auto-post)")
        push("🌱 로운 자동 업로드", "토큰이 아직 없어요. 설정이 필요해요.", "warn")
        return 2

    today = dt.date.today()
    lookback = int(cfg.get("lookback_days", LOOKBACK_DAYS))
    if args.date:
        days = [dt.date.fromisoformat(args.date)]
    else:
        days = [today - dt.timedelta(days=n) for n in range(lookback, -1, -1)]  # 오래된 날부터

    posted = []
    for day in days:
        if day.isoformat() in state["posted"] and not args.force:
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

    if posted:
        lines = []
        for day, res in posted:
            label = "오늘" if day == today else f"{day.month}/{day.day}"
            tags = " ".join(res.get("hashtags") or [])
            lines.append(f"{label} {res.get('photos')}장{(' ' + tags) if tags else ''}")
        title = "🌱 로운 오늘 사진 올렸어요" if posted[-1][0] == today and len(posted) == 1 else "🌱 로운 사진 올렸어요"
        push(title, " · ".join(lines) + " — 문구를 써 주세요")
    return 0


if __name__ == "__main__":
    sys.exit(main())
