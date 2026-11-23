#!/usr/bin/env bash
set -euo pipefail
action=${1:-}
name=${2:-}
if [[ $EUID != 0 || ! $name =~ ^[a-z][a-z0-9_-]{0,40}$ || ! $action =~ ^(set|remove)$ ]]; then
  echo 'Usage (root): bash team-user.sh set|remove USERNAME' >&2
  exit 2
fi
dir=/etc/caddy/kit-team
install -d -o root -g caddy -m 0750 "$dir"
exec 9>"/run/lock/kit-ai-team.lock"
flock 9
if [[ $action == set ]]; then
  # Only the bcrypt hash reaches the account file.
  record=$(htpasswd -nBC 10 "$name")
  file=$(mktemp "$dir/.member.XXXXXX")
  trap 'rm -f "$file"' EXIT
  printf '%s %s\n' "$name" "${record#*:}" > "$file"
  chgrp caddy "$file"
  chmod 0640 "$file"
  mv "$file" "$dir/$name.user"
else
  rm -f "$dir/$name.user"
fi
if [[ -f /etc/kit-ai/active-site ]]; then
  systemctl reload caddy
fi
