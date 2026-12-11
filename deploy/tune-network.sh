#!/usr/bin/env bash
# Persistent VPS network tuning for Russian ISP PPPoE (MTU 1480/1492) & LTE/5G links.
# Prevents PMTU blackholes on TLS 1.3 / large images and activates BBR FQ pacing on eth0.
set -euo pipefail

cat <<'EOF' > /etc/sysctl.d/99-sloosh-network.conf
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_base_mss = 1280
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_rmem = 4096 131072 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
EOF
sysctl --system >/dev/null

IFACE="$(ip route show default | awk '/default/ {print $5; exit}')"
if [ -n "$IFACE" ]; then
  tc qdisc replace dev "$IFACE" root fq
fi

iptables -t mangle -C FORWARD -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360 2>/dev/null || \
  iptables -t mangle -I FORWARD 1 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
iptables -t mangle -C OUTPUT -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360 2>/dev/null || \
  iptables -t mangle -I OUTPUT 1 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
