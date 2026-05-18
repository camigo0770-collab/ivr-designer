#!/bin/bash
cd "$(dirname "$0")"

PID_FILE="server.pid"

if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE")
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    rm -f "$PID_FILE"
    echo "서버 중지 완료 (PID: $PID)"
  else
    echo "프로세스가 이미 종료되어 있습니다"
    rm -f "$PID_FILE"
  fi
else
  # PID 파일 없으면 포트로 강제 종료
  PIDS=$(lsof -ti:3030 2>/dev/null)
  if [ -n "$PIDS" ]; then
    echo "$PIDS" | xargs kill
    echo "포트 3030 프로세스 종료 완료"
  else
    echo "실행 중인 서버가 없습니다"
  fi
fi
