#!/usr/bin/env python3
"""지금까지 쓴 로운 글 전체에 해시태그 달기(한 번만 돌리는 작업).

POST /api/auto-post/hashtags 를 10개씩 계속 불러 끝까지 간다. 이미 해시태그가 있는 글은 건너뛰니
중간에 끊겨도 다시 돌리면 이어서 된다. 바뀌기 전 본문은 전부 backup 파일에 남긴다.

  backfill_hashtags.py --dry-run        # 무엇이 달릴지 보기만 (글 안 바뀜)
  backfill_hashtags.py                  # 실제로 달기
  backfill_hashtags.py --restore FILE   # 되돌리기 (backup 파일의 원래 본문으로)
"""
import argparse
import datetime as dt
import json
import sys
import urllib.request
from pathlib import Path

HOME = Path.home()
CONFIG = HOME / ".slstudio" / "roun_autopost.json"
BACKUP_DIR = HOME / ".slstudio" / "roun_hashtag_backups"


def call(cfg, payload):
    req = urllib.request.Request(
        cfg.get("base_url", "https://roun.sl-studio.dev").rstrip("/") + "/api/auto-post/hashtags",
        data=json.dumps(payload).encode(), method="POST",
        headers={"authorization": f"Bearer {cfg['token']}", "content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=320) as r:
        return json.loads(r.read())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--restore", help="backup jsonl 파일")
    ap.add_argument("--limit", type=int, default=10)
    args = ap.parse_args()
    cfg = json.loads(CONFIG.read_text())

    if args.restore:
        rows = [json.loads(line) for line in Path(args.restore).read_text().splitlines() if line.strip()]
        rows = [{"id": r["id"], "body": r["before"]} for r in rows if r.get("status") == "tagged"]
        restored = 0
        for i in range(0, len(rows), 100):
            restored += call(cfg, {"restore": rows[i:i + 100]})["restored"]
        print(f"되돌림 {restored}/{len(rows)}")
        return 0

    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    out = BACKUP_DIR / f"{dt.datetime.now():%Y%m%d-%H%M%S}{'-dryrun' if args.dry_run else ''}.jsonl"
    counts, cursor = {}, 0
    with out.open("w") as f:
        while cursor is not None:
            res = call(cfg, {"cursor": cursor, "limit": args.limit, "dryRun": args.dry_run})
            for r in res["results"]:
                counts[r["status"]] = counts.get(r["status"], 0) + 1
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
                if r.get("hashtags"):
                    print(f"#{r['id']}: {' '.join(r['hashtags'])}", flush=True)
                elif r["status"] == "error":
                    print(f"#{r['id']}: 오류 {r.get('error')}", flush=True)
            cursor = res["nextCursor"]
    print(f"끝: {counts} · 백업 {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
