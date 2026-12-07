#!/bin/sh
set -e
cd "$(dirname "$0")/../.."
npm run build >/dev/null
[ -f scripts/e2e/code.y4m ] || node scripts/e2e/make-video.ts
npx vite preview --port 4173 --strictPort >/dev/null 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null' EXIT
sleep 2
PROTO=http; [ -f .certs/cert.pem ] && PROTO=https
node scripts/e2e/run.ts "$PROTO://localhost:4173"
