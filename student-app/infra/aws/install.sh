#!/usr/bin/env bash
# Run on a dedicated Ubuntu 24.04 x86_64 host, from an unpacked release.
set -euo pipefail
host=${1:-}
models=${2:-}
member=${3:-}
if [[ $EUID != 0 || $# != 3 || ! $host =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ || ! -f $models || ! $member =~ ^[a-z][a-z0-9_-]{0,40}$ ]]; then
  echo 'Usage (root): bash infra/aws/install.sh DNS_HOST /absolute/models.tar FIRST_USERNAME' >&2
  exit 2
fi
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 && $(uname -m) == x86_64 ]] || { echo 'Expected Ubuntu 24.04 x86_64' >&2; exit 1; }
provider=/etc/kit-ai/provider.env
[[ -s $provider && $(stat -c %u:%a "$provider") == 0:600 ]] || { echo "Create a root-owned, mode 0600 $provider with the selected model provider settings." >&2; exit 1; }
exec 8>/run/lock/kit-ai-install.lock
flock 8
root=$(cd "$(dirname "$0")/../.." && pwd)
[[ -f "$root/web/index.html" && -f "$root/apps/api/src/server.mjs" ]] || { echo 'Use the extracted release archive' >&2; exit 1; }
base=/opt/kit-ai
install -d -m 0755 "$base/releases" /var/lib/kit-ai
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl python3-venv apache2-utils xz-utils
if [[ ! -x "$base/node/bin/node" ]] || [[ $("$base/node/bin/node" --version) != v22.23.2 ]]; then
  curl -fsSL --retry 3 https://nodejs.org/dist/v22.23.2/node-v22.23.2-linux-x64.tar.xz -o "$work/node.tar.xz"
  (cd "$work" && echo 'd60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307  node.tar.xz' | sha256sum -c -)
  install -d "$base/node"
  tar -xJf "$work/node.tar.xz" --strip-components=1 -C "$base/node"
fi
if ! command -v caddy >/dev/null || [[ $(caddy version) != v2.11.9* ]]; then
  curl -fsSL --retry 3 https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.deb -o "$work/caddy.deb"
  (cd "$work" && echo 'bbea4aeaadc86b233c168cc33bad9daa1cbce756dc08949b783b45398f8e65cb  caddy.deb' | sha256sum -c -)
  DEBIAN_FRONTEND=noninteractive apt-get install -y "$work/caddy.deb"
fi
id kit-ai >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/kit-ai-runtime --shell /usr/sbin/nologin kit-ai
release=$(mktemp -d "$base/releases/release.XXXXXXXX")
# An incoming archive has regular files only. All deployed executables run via node/python/bash.
cp -R "$root"/{apps,workers,infra,web} "$release/"
chown -R root:root "$release"
chmod -R u=rwX,go=rX "$release"
chmod 0755 "$release"
[[ -x "$base/venv/bin/python" ]] || python3 -m venv "$base/venv"
"$base/venv/bin/python" -m pip install --disable-pip-version-check --only-binary=:all: -r "$release/workers/knowledge/genaius/requirements-cpu.txt"

model_hash=$(sha256sum "$models" | cut -d' ' -f1)
model_root=/var/lib/kit-ai/models-$model_hash
if [[ -d $model_root ]]; then
  (cd "$model_root/hub" && sha256sum -c "$release/workers/knowledge/genaius/cpu-models.sha256")
else
  stage=$(mktemp -d /var/lib/kit-ai/model-stage.XXXXXXXX)
  python3 - "$models" "$stage" <<'PY'
import sys, tarfile
with tarfile.open(sys.argv[1]) as archive:
    if not all(m.isfile() and m.name.startswith('hub/') for m in archive):
        raise ValueError('Expected the build.py model archive')
    archive.extractall(sys.argv[2], filter='data')
PY
  (cd "$stage/hub" && sha256sum -c "$release/workers/knowledge/genaius/cpu-models.sha256")
  chmod -R u=rwX,go=rX "$stage"
  chmod 0755 "$stage"
  mv "$stage" "$model_root"
fi
(cd "$release" && runuser -u kit-ai -- env HF_HOME="$model_root" GENAIUS_PYTHON="$base/venv/bin/python" GENAIUS_ENCODER_BACKEND=cpu OPENBLAS_NUM_THREADS=2 "$base/node/bin/node" infra/aws/check-retrieval.mjs)
# First-boot provisioning may have staged root-only team hashes before Caddy existed.
install -d -o root -g caddy -m 0750 /etc/caddy/kit-team
find /etc/caddy/kit-team -maxdepth 1 -type f -name '*.user' -exec chown root:caddy {} + -exec chmod 0640 {} +
if [[ ! -f "/etc/caddy/kit-team/$member.user" ]]; then
  bash "$release/infra/aws/team-user.sh" set "$member"
fi
install -d -m 0755 /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=KIT_HOST=%s\n' "$host" > /etc/systemd/system/caddy.service.d/kit-ai.conf
cat > /etc/kit-ai/runtime.env <<EOF
API_HOST=127.0.0.1
PORT=3001
API_PUBLIC_ORIGIN=https://$host
HF_HOME=$model_root
GENAIUS_PYTHON=$base/venv/bin/python
GENAIUS_ENCODER_BACKEND=cpu
OPENBLAS_NUM_THREADS=2
GENAIUS_TRACE_DIR=/var/lib/kit-ai-runtime/traces
GENAIUS_REVIEW_SYNC_DIR=/var/lib/kit-ai-runtime/review-sync
EOF
install -m 0644 "$release/infra/aws/kit-ai.service" /etc/systemd/system/kit-ai.service
install -o root -g caddy -m 0640 "$release/infra/aws/Caddyfile" /etc/caddy/Caddyfile
KIT_HOST="$host" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
previous=$(readlink "$base/current" || true)
ln -s "$release" "$base/next"
mv -Tf "$base/next" "$base/current"
systemctl daemon-reload
systemctl enable kit-ai caddy
systemctl restart kit-ai
ready=false
for attempt in {1..20}; do
  if curl -fsS http://127.0.0.1:3001/api/health 2>/dev/null | python3 -c 'import json,sys; sys.exit(not json.load(sys.stdin)["pipelines"]["genaius"]["configured"])' 2>/dev/null; then
    ready=true
    break
  fi
  sleep 1
done
if [[ $ready != true ]]; then
  if [[ -n $previous ]]; then
    ln -s "$previous" "$base/next"
    mv -Tf "$base/next" "$base/current"
    systemctl restart kit-ai
  fi
  echo 'API readiness failed. Check the model configuration and journalctl -u kit-ai.' >&2
  exit 1
fi
systemctl restart caddy
touch /etc/kit-ai/active-site
for attempt in {1..60}; do
  web_status=$(curl -s --max-time 4 --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$host/" || true)
  api_status=$(curl -s --max-time 4 --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$host/api/health" || true)
  if [[ $web_status == 401 && $api_status == 401 ]]; then
    printf 'Team web and API: https://%s\n' "$host"
    exit 0
  fi
  sleep 2
done
echo 'Public TLS or the team login challenge is not ready. Check DNS, ports 80/443 and journalctl -u caddy.' >&2
exit 1
