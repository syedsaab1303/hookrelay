#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 server for HookRelay (Oracle Cloud Ampere A1, or any
# Ubuntu VM; x86-64 and ARM64). Run it as the normal user (ubuntu), not root:
#
#   bash scripts/deploy/setup-server.sh
#
# 1. opens ports 80 and 443 in the server's own firewall. Oracle's Ubuntu images ship iptables
#    rules that reject everything but SSH, IN ADDITION to the security list in the cloud console.
#    Done before Docker is installed, so the saved rules do not contain Docker's own chains.
# 2. installs Docker Engine and the Compose plugin from Docker's official apt repository.
# 3. lets this user run docker without sudo (log out and in again afterwards).
# Safe to run twice.
set -euo pipefail

if [[ ${EUID} -eq 0 ]]; then
  echo "Run this as your normal user (for example ubuntu), not as root: it uses sudo itself." >&2
  exit 1
fi

echo "== 1/3 firewall: allow HTTP (80) and HTTPS (443)"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl git openssl \
  iptables-persistent netfilter-persistent
for port in 80 443; do
  if sudo iptables -C INPUT -p tcp --dport "${port}" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
    echo "   port ${port}: already open"
  else
    sudo iptables -I INPUT -p tcp --dport "${port}" -m conntrack --ctstate NEW -j ACCEPT
    echo "   port ${port}: opened"
  fi
done
sudo netfilter-persistent save

echo "== 2/3 Docker Engine + Compose plugin"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  echo "   already installed: $(docker --version)"
else
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-${VERSION_CODENAME}}")"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${codename} stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
sudo systemctl enable --now docker

echo "== 3/3 docker without sudo for ${USER}"
sudo usermod -aG docker "${USER}"

cat <<'NEXT'

Done. Log out and log in again (so the docker group applies), then:

  git clone https://github.com/syedsaab1303/hookrelay.git
  cd hookrelay
  bash scripts/deploy/init-env.sh <your-domain>      # for example hookrelay-demo.duckdns.org
  bash scripts/deploy/prod.sh up -d --build

Full runbook: docs/DEPLOY.md
NEXT
