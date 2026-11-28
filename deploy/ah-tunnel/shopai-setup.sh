#!/usr/bin/env bash
# Run as root on the ShopAI box. Lets the basement host open ONE listener,
# 172.19.0.1:18443 on the "shopai" docker network, that forwards to
# api.ah.nl:443 from the home IP. The key can do nothing else: no shell,
# no other ports, no password login. Idempotent.
set -euo pipefail

PUBKEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG+WjfMpKfUNrAb/oj2P2VATve8hveXi6dK3FzPlroky ah-tunnel@luckybets'

id ahtunnel >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin ahtunnel
install -d -m 700 -o ahtunnel -g ahtunnel /home/ahtunnel/.ssh
printf 'restrict,port-forwarding,permitlisten="172.19.0.1:18443",command="/bin/false" %s\n' "$PUBKEY" > /home/ahtunnel/.ssh/authorized_keys
chown ahtunnel:ahtunnel /home/ahtunnel/.ssh/authorized_keys
chmod 600 /home/ahtunnel/.ssh/authorized_keys

cat > /etc/ssh/sshd_config.d/50-ahtunnel.conf <<'EOF'
# ShopAI: the basement host forwards api.ah.nl:443 to 172.19.0.1:18443.
Match User ahtunnel
    GatewayPorts clientspecified
    AllowTcpForwarding remote
    PasswordAuthentication no
    X11Forwarding no
    PermitTTY no
    AllowAgentForwarding no
EOF
sshd -t
systemctl reload ssh

ufw allow in from 172.19.0.0/16 to 172.19.0.1 port 18443 proto tcp comment 'shopai AH tunnel'

grep -q '^AH_TUNNEL=' /opt/shopai/.env || echo 'AH_TUNNEL=172.19.0.1:18443' >> /opt/shopai/.env

echo "OK: ahtunnel user, sshd match block, ufw rule, AH_TUNNEL in /opt/shopai/.env"
