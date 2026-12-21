#!/bin/sh
# One agent turn. The model is reachable only as 127.0.0.1:11434 -> /sock/model.sock (served by the web process).
set -eu
# Files the agent writes stay editable by the web process (the work tree is shared with it).
umask 000
mkdir -p /tmp/home
socat TCP-LISTEN:11434,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/sock/model.sock 2>/tmp/socat.log &
sleep 0.3
cd /work
exec pi -p --mode json --offline --no-session --model "relay/${IZ_MODEL}" \
  --no-skills --no-prompt-templates --no-themes --no-mcp "$(cat /sock/prompt.txt)"
