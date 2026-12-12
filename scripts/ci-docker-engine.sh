#!/usr/bin/env bash
# CI: make sure the self-hosted runner's Docker engine answers before the integration job uses it (run once, as that
# job's first step).
#
# The runner (a logon task on BagEnd) comes back after a reboot on its own; Docker Desktop does only when it is set to
# start at sign-in. So: if the engine is down and Docker Desktop isn't running, start it, then wait for the engine.
# The start can't take the runner down with it: Start-Process launches Docker Desktop outside the job's process tree
# (its launcher exits at once), and the empty RUNNER_TRACKING_ID keeps the runner's orphan-process cleanup off it.
# Still down at the deadline → fail with a clear error instead of letting the suites skip or fail on a missing pipe.
#
# Usage: bash scripts/ci-docker-engine.sh [seconds to wait, default 300]
set -u
deadline=$((SECONDS + ${1:-300}))

up() { docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; }
report() { echo "Docker engine up: $(docker info --format '{{.ServerVersion}} ({{.OperatingSystem}}, {{.Name}})' 2>/dev/null)"; }

if ! command -v docker >/dev/null 2>&1; then
  echo "::error title=Docker CLI missing::docker is not on the runner's PATH (start-runner.ps1 puts Docker Desktop's resources\\bin there)."
  exit 1
fi
if up; then report; exit 0; fi

# Docker Desktop's CLI lives in <install>/resources/bin; the app is <install>/Docker Desktop.exe.
install="$(dirname "$(dirname "$(dirname "$(command -v docker)")")")"
app="$install/Docker Desktop.exe"
if tasklist //FI "IMAGENAME eq Docker Desktop.exe" //NH 2>/dev/null | grep -qi 'Docker Desktop.exe'; then
  echo "Docker Desktop is running but its engine isn't answering yet: waiting."
elif [ -f "$app" ]; then
  echo "Docker engine down and Docker Desktop not running: starting $app"
  RUNNER_TRACKING_ID='' powershell.exe -NoProfile -NonInteractive -Command "Start-Process -FilePath '$(cygpath -w "$app")' -WindowStyle Minimized"
else
  echo "Docker engine down and Docker Desktop not found at $app: waiting in case it is starting."
fi

until up; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error title=Docker engine unreachable::The runner's Docker engine did not answer within ${1:-300}s ($(docker context show 2>/dev/null) context). Start Docker Desktop on the runner machine (and turn on 'Start Docker Desktop when you sign in'), then re-run the job."
    docker info 2>&1 | tail -n 5
    exit 1
  fi
  sleep 5
done
report
