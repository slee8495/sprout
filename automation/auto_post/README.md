# 로운 하루 한 번 자동 업로드

아이폰 사진 → iCloud 사진 → 이 맥의 사진 보관함 → `auto_post.py` (매일 21:00, launchd)
→ 오늘 사진 중 3~5장 선택 → `POST /api/auto-post` → 서버가 AI 해시태그만 본문에 넣어 게시
→ 컨트롤 타워 앱 푸시 "오늘 사진 올렸어요". 문구는 사람이 앱에서 직접 쓴다.

- 사진 고르기: 애플 사진 앱 미적 점수로 후보 12장(20초 안 연사는 한 장) → `claude -p --model sonnet`
  이 썸네일을 보고 3~5장. 타워 게이트가 넘김이면 모델 없이 점수 상위 4장.
- 가족 푸시는 안 보낸다(해시태그만 있는 글이라). 올린 사람에게만 타워 앱 푸시.
- **iCloud 가 늦게 올라와도**: 매번 오늘 포함 지난 3일(`lookback_days`)을 다시 본다. 아직 안 올린 날짜에 사진이 있으면
  그 날짜(찍은 날)로 글을 올린다. 그날 사진이 3장 미만이면 더 올라오길 기다렸다가 3일째에 있는 만큼 올린다.
  한 번 올린 날짜는 다시 안 올린다(뒤늦게 온 사진은 그 글에 안 붙음) — `~/.slstudio/roun_autopost_state.json`.
- 로그 `~/.slstudio/roun_autopost.log`.

## 설치 (한 번)

1. 로운 웹 → 설정 → **Daily auto-post** → Show token (관리자 계정에만 보임)
2. `~/.slstudio/roun_autopost.json` (chmod 600):
   ```json
   {"token": "rap_...", "base_url": "https://roun.sl-studio.dev", "child_ids": [], "prefer_persons": []}
   ```
   `child_ids` 비우면 가족의 아이(child) 전부에 태그. `prefer_persons` 에 사진 앱 '사람' 이름을 넣으면 그 얼굴 사진을 앞으로.
3. 파이썬 venv: `python3 -m venv ~/.slstudio/roun-autopost-venv && ~/.slstudio/roun-autopost-venv/bin/pip install osxphotos`
4. **전체 디스크 접근 권한**: 시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 권한 → `+` →
   `/Library/Frameworks/Python.framework/Versions/3.11/Resources/Python.app` 와 `/bin/bash` 추가.
   (사진 보관함은 macOS 가 막아 둬서, launchd 가 띄우는 파이썬에 권한이 있어야 읽힌다.)
5. `cp com.slstudio.roun-autopost.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.slstudio.roun-autopost.plist`
6. 시험: `launchctl kickstart gui/$(id -u)/com.slstudio.roun-autopost` 후 로그 확인. 고르기만 보려면 `./run.sh --dry-run`.

## 해시태그 일괄 달기 (지난 글 전부, 한 번)

```
~/.slstudio/roun-autopost-venv/bin/python backfill_hashtags.py --dry-run   # 미리보기
~/.slstudio/roun-autopost-venv/bin/python backfill_hashtags.py             # 실제
~/.slstudio/roun-autopost-venv/bin/python backfill_hashtags.py --restore ~/.slstudio/roun_hashtag_backups/<파일>.jsonl
```
토큰 주인이 쓴 게시글만, 이미 `#태그` 가 있는 글은 건너뜀. 본문 끝에 한 줄로 붙인다.

## 쑥쑥찰칵(Babyfolio)

공개 API 가 없어 직접 못 가져온다. 쑥쑥찰칵에서 사진을 '사진 앱에 저장'하면 iCloud 를 타고 이 루프가 같이 집는다.
