#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 server for HookRelay (AWS EC2, Oracle Cloud, or any Ubuntu
# VM; x86-64 and ARM64). Run it as the normal user (ubuntu), not root:
#
#   bash scripts/deploy/setup-server.sh
#
# 1. opens ports 80 and 443 in the server's own firewall, but only where that firewall rejects
#    traffic: Oracle's Ubuntu images ship iptables rules that reject everything but SSH, IN
#    ADDITION to the security list in the cloud console. AWS and most other clouds ship no rules
#    there (the security group is the firewall), so nothing is changed on them. Done before Docker
#    is installed, so the saved rules do not contain Docker's own chains.
# 2. adds a 2 GB swap file when the server has less than 6 GB of memory: on a 4 GB server, building
#    new images while the stack runs could otherwise run out of memory.
# 3. installs Docker Engine and the Compose plugin from Docker's official apt repository.
# 4. lets this user run docker without sudo (log out and in again afterwards).
# Safe to run twice.
set -euo pipefail

if [[ ${EUID} -eq 0 ]]; then
  echo "Run this as your normal user (for example ubuntu), not as root: it uses sudo itself." >&2
  exit 1
fi

echo "== 1/4 firewall: allow HTTP (80) and HTTPS (443)"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl git openssl
# Read the rules first, then match: `iptables | grep -q` under pipefail can fail on SIGPIPE.
input_rules="$(sudo iptables -S INPUT 2>/dev/null || true)"
if grep -qE -- '^-P INPUT DROP|-j (REJECT|DROP)' <<<"${input_rules}"; then
  # iptables-persistent replaces ufw; only servers that already filter this way get it.
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent netfilter-persistent
  for port in 80 443; do
    if sudo iptables -C INPUT -p tcp --dport "${port}" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
      echo "   port ${port}: already open"
    else
      sudo iptables -I INPUT -p tcp --dport "${port}" -m conntrack --ctstate NEW -j ACCEPT
      echo "   port ${port}: opened"
    fi
  done
  sudo netfilter-persistent save
else
  echo "   the server's own firewall rejects nothing: the cloud's security group decides (open 80/443 there)"
fi

echo "== 2/4 swap"
mem_mb=$(( $(awk '/^MemTotal:/ { print $2 }' /proc/meminfo) / 1024 ))
if [[ -n "$(swapon --show --noheadings)" ]]; then
  echo "   already on: $(swapon --show --noheadings | awk '{ print $1, $3 }' | paste -sd ' ')"
elif (( mem_mb >= 6144 )); then
  echo "   ${mem_mb} MB of memory: no swap needed"
else
  echo "   ${mem_mb} MB of memory: adding a 2 GB swap file (/swapfile)"
  sudo fallocate -l 2G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  # Swap is the emergency reserve, not a place for PostgreSQL's or Kafka's working memory.
  echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-hookrelay-swap.conf >/dev/null
  sudo sysctl -q -p /etc/sysctl.d/99-hookrelay-swap.conf
fi

echo "== 3/4 Docker Engine + Compose plugin"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  echo "   already installed: $(docker --version)"
else
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck source=/dev/null
  codename="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-${VERSION_CODENAME}}")"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${codename} stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
sudo systemctl enable --now docker

echo "== 4/4 docker without sudo for ${USER}"
sudo usermod -aG docker "${USER}"

cat <<'NEXT'

Done. Log out and log in again (so the docker group applies), then:

  cd hookrelay
  bash scripts/deploy/init-env.sh <your-domain>      # for example hookrelay-demo.duckdns.org
  bash scripts/deploy/prod.sh up -d --build

Full runbook: docs/DEPLOY.md
NEXT
