#!/bin/bash
cd "$(dirname "$0")"

PID_FILE="server.pid"

if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE")
  if kill -0 "$OLD_PID" 2>/dev/null; then
    echo "이미 실행 중입니다 (PID: $OLD_PID)"
    echo "중지하려면: ./stop.sh"
    exit 1
  else
    rm -f "$PID_FILE"
  fi
fi

nohup node server.js > server.log 2>&1 &
echo $! > "$PID_FILE"
sleep 1

if kill -0 "$(cat $PID_FILE)" 2>/dev/null; then
  echo "서버 시작 완료 (PID: $(cat $PID_FILE))"
  echo "주소: http://localhost:3030"
  echo "로그: tail -f server.log"
else
  echo "서버 시작 실패 — 로그 확인:"
  cat server.log
  exit 1
fi
