#!/bin/bash
# launchd(com.slstudio.roun-autopost)가 매일 21:00 에 부른다. 맥이 자고 있었으면 깨어날 때 돈다.
cd "$(dirname "$0")" || exit 1
if [ -f "$HOME/.slstudio/claude_env" ]; then . "$HOME/.slstudio/claude_env"; fi
export PATH="$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# 컨트롤 타워 예산 게이트 — 넘기라고 하면 이번 차례는 모델을 부르지 않는다. 타워가 없거나 고장이면 그냥 진행.
# (이 루프는 넘김이어도 사진은 올린다: 모델 없이 애플 사진 점수 상위 4장 + 서버 해시태그)
TOWER_GATE="$HOME/.slstudio/tower/gate"; if [ -x "$TOWER_GATE" ] && ! "$TOWER_GATE" roun_autopost; then export ROUN_AUTOPOST_NO_AI=1; fi

exec "$HOME/.slstudio/roun-autopost-venv/bin/python" -I auto_post.py "$@"
