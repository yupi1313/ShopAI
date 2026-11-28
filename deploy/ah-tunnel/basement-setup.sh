#!/usr/bin/env bash
# Run with sudo on the basement host (Sportarm/LuckyBets box, home IP).
# Keeps an ssh -R open to the ShopAI box so its server reaches api.ah.nl
# from here. The key /etc/ah-tunnel/id_ed25519 is only allowed that one
# forward on the other side (shopai-setup.sh). Idempotent.
set -euo pipefail

install -d -m 700 /etc/ah-tunnel
test -f /etc/ah-tunnel/id_ed25519 || ssh-keygen -q -t ed25519 -N '' -C ah-tunnel@luckybets -f /etc/ah-tunnel/id_ed25519

cat > /etc/systemd/system/ah-tunnel.service <<'EOF'
[Unit]
Description=ShopAI: api.ah.nl:443 forwarded to the ShopAI box (172.19.0.1:18443)
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/usr/bin/ssh -N -T \
  -i /etc/ah-tunnel/id_ed25519 -o IdentitiesOnly=yes \
  -o UserKnownHostsFile=/etc/ah-tunnel/known_hosts -o StrictHostKeyChecking=accept-new \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 \
  -R 172.19.0.1:18443:api.ah.nl:443 \
  ahtunnel@116.203.224.204
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now ah-tunnel.service
sleep 3
systemctl --no-pager --lines=5 status ah-tunnel.service
