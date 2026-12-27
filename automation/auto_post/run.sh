#!/bin/bash
# launchd(com.slstudio.roun-autopost)가 매일 21:00 에 부른다. 맥이 자고 있었으면 깨어날 때 돈다.
cd "$(dirname "$0")" || exit 1
if [ -f "$HOME/.slstudio/claude_env" ]; then . "$HOME/.slstudio/claude_env"; fi
export PATH="$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# 컨트롤 타워 예산 게이트 — 넘기라고 하면 이번 차례는 모델을 부르지 않는다. 타워가 없거나 고장이면 그냥 진행.
# (이 루프는 넘김이어도 사진은 올린다: 모델 없이 애플 사진 점수 상위 4장 + 서버 해시태그)
TOWER_GATE="$HOME/.slstudio/tower/gate"; if [ -x "$TOWER_GATE" ] && ! "$TOWER_GATE" roun_autopost; then export ROUN_AUTOPOST_NO_AI=1; fi

# /usr/bin/python3 (Xcode): python.org 파이썬은 앱 번들이라 launchd 에서 사진 보관함 권한이 안 통한다
# 30분 넘게 걸리면 끊는다(다음 날 차례가 막히지 않게). launchd 가 직접 띄우는 건 bash 여야 권한이 통해서 타임아웃은 여기서.
exec /usr/bin/perl -e 'alarm shift; exec @ARGV' "${ROUN_AUTOPOST_TIMEOUT:-1800}" /usr/bin/python3 -I auto_post.py "$@"
