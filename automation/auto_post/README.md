# 로운 하루 한 번 자동 업로드

아이폰 사진 → iCloud 사진 → 이 맥의 사진 보관함 → `auto_post.py` (매일 21:00, launchd)
→ 오늘 사진 중 3~5장 선택 → `POST /api/auto-post` → 서버가 AI 해시태그만 본문에 넣어 게시
→ 가족 모두에게 로운 앱 푸시(실패·경고만 컨트롤 타워 앱으로). 문구는 사람이 앱에서 직접 쓴다.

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
   `child_ids` 비우면 가족의 아이(child) 전부에 태그. `prefer_persons` 에 사진 앱 '사람' 이름을 넣으면 그 얼굴 사진을 앞으로(스키마가 바뀌면 조용히 무시).
3. **전체 디스크 접근 권한**: 시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 권한 → `/bin/bash` 켜기.
   사진 보관함(`Photos.sqlite`)은 `/usr/bin/python3`(Xcode, 표준 라이브러리만)로 직접 읽는다.
   - osxphotos·python.org 파이썬을 안 쓰는 이유: python.org 파이썬은 `Python.app` 번들이라 bash 의 권한을
     물려받지 못하고 따로 막힌다(권한을 줘도 launchd 에서 EPERM/허용 창 대기로 멈춤). uv 파이썬도 허용 창에서 멈췄다.
   - launchd 가 직접 띄우는 프로그램이 `/bin/bash` 여야 한다(perl 등을 앞에 두면 권한이 안 통함) → 30분 타임아웃은 `run.sh` 안에서.
4. `cp com.slstudio.roun-autopost.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.slstudio.roun-autopost.plist`
5. 시험: `launchctl kickstart gui/$(id -u)/com.slstudio.roun-autopost` 후 로그 확인. 고르기만 보려면 `./run.sh --dry-run`.

## 해시태그 일괄 달기 (지난 글 전부, 한 번)

```
/usr/bin/python3 backfill_hashtags.py --dry-run   # 미리보기
/usr/bin/python3 backfill_hashtags.py             # 실제
/usr/bin/python3 backfill_hashtags.py --restore ~/.slstudio/roun_hashtag_backups/<파일>.jsonl
```
토큰 주인이 쓴 게시글만, 이미 `#태그` 가 있는 글은 건너뜀. 본문 끝에 한 줄로 붙인다.

## 쑥쑥찰칵(Babyfolio)

공개 API 가 없어 직접 못 가져온다. 쑥쑥찰칵에서 사진을 '사진 앱에 저장'하면 iCloud 를 타고 이 루프가 같이 집는다.

## 밀린 날 한 번에 채우기

로운의 마지막 글 다음 날부터 오늘까지, 사진이 있는 날마다 그날 날짜로 글을 올린다(하루 3~5장 + 해시태그).
오래 걸리니 launchd 로 시간 제한을 늘려서 한 번 돌린다. 중간에 끊겨도 다시 돌리면 올린 날은 건너뛴다.

```
./run.sh --catch-up --dry-run          # 어떤 날 몇 장이 올라갈지 보기 (launchd 로 돌려야 사진 보관함이 읽힘)
ROUN_AUTOPOST_TIMEOUT=21600 ./run.sh --catch-up
./run.sh --since 2026-10-01            # 시작 날짜를 직접
```
claude 를 부르기 전마다 타워 게이트를 다시 묻고, 넘김이면 그날은 사진 앱 점수 순으로 고른다. 끝나면 푸시 한 번.

## 늦게 들어온 사진 (밤 9시 이후 촬영, iCloud 지각)

이미 올린 날도 지난 3일 동안은 매일 다시 본다. 올릴 때 본 사진(`seen`)에 없던 사진이 새로 생겼으면
claude 가 이미 올린 사진과 비교해서 다른 장면이고 잘 나온 것만 골라(한 번에 최대 2장, 한 글에 합쳐 최대 4장)
`appendTo` 로 **그날 글에 사진을 더한다**(새 글 아님, 해시태그·가족 알림 없음). 더하면 푸시에 "12/26 글에 늦게 온 사진 2장 추가".
AI 가 판단을 못 한 차례(게이트 넘김 등)는 다음 차례에 다시 본다.
