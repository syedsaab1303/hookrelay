#!/usr/bin/env bash
# Points the DuckDNS domain at this server on every boot. AWS gives a new public IP each time the
# instance is stopped and started, so without this the site is lost after every night's stop.
# Run it once on the server, as the normal user:
#
#   bash scripts/deploy/setup-duckdns.sh hookrelay-demo
#
# It asks for the DuckDNS token (shown at duckdns.org after signing in; nothing appears as you
# paste it) and keeps it in a file only root can read. Safe to run twice.
set -euo pipefail

domain="${1:-}"
domain="${domain%.duckdns.org}"
if [[ ! "${domain}" =~ ^[a-z0-9-]+$ ]]; then
  echo "Usage: bash scripts/deploy/setup-duckdns.sh <subdomain>   (for example hookrelay-demo)" >&2
  exit 1
fi
read -rsp "DuckDNS token: " token
echo
# Take the token out of whatever arrived: terminals can add spaces or control characters to a paste.
if [[ ! "${token}" =~ [0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12} ]]; then
  echo "No DuckDNS token in the ${#token} characters received (it looks like 8-4-4-4-12 letters and digits)." >&2
  exit 1
fi
token="${BASH_REMATCH[0]}"

# A curl config file, so the token never appears in the process list or the logs. An empty ip=
# makes DuckDNS use the address the request comes from.
sudo install -m 600 -o root -g root /dev/null /etc/duckdns.curl
printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip="\n' "${domain}" "${token}" \
  | sudo tee /etc/duckdns.curl >/dev/null

sudo tee /etc/systemd/system/duckdns.service >/dev/null <<'UNIT'
[Unit]
Description=Point the DuckDNS domain at this server
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=1h
StartLimitBurst=20

[Service]
Type=oneshot
# DuckDNS answers "OK" or "KO", both with status 200.
ExecStart=/bin/sh -c 'test "$(curl -sS --max-time 20 --config /etc/duckdns.curl)" = OK'
Restart=on-failure
RestartSec=15

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable duckdns.service
if sudo systemctl restart duckdns.service; then
  echo "Done: ${domain}.duckdns.org points at this server, and will after every start."
else
  sudo systemctl stop duckdns.service
  echo "DuckDNS refused the update: check the subdomain and the token, then run this again." >&2
  exit 1
fi
