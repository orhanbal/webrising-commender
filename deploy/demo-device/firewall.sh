#!/bin/sh
# Demo device egress rules (MR-09 / MSAG-18). Run once as root on the Docker
# host after the demo-egress network exists (bridge wc-demo0). The container
# may reach public web servers (the gateway over HTTPS) and DNS; every private,
# loopback, link-local and metadata address, and the host itself, is refused.
# Idempotent: re-running replaces the rules. Persist with your distro's
# iptables-persistent / netfilter-persistent.
set -eu
BRIDGE=${BRIDGE:-wc-demo0}
CHAIN=WC_DEMO_EGRESS
iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"
iptables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4; do
  iptables -A "$CHAIN" -d "$net" -j REJECT
done
# Public egress: web (the gateway, package mirrors) and DNS only; nothing else (MSAG-22 F-8).
iptables -A "$CHAIN" -p tcp -m multiport --dports 80,443 -j RETURN
iptables -A "$CHAIN" -p udp --dport 53 -j RETURN
iptables -A "$CHAIN" -p tcp --dport 53 -j RETURN
iptables -A "$CHAIN" -j REJECT
# Forwarded traffic from the demo bridge (to other containers and the LAN).
iptables -C DOCKER-USER -i "$BRIDGE" -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER -i "$BRIDGE" -j "$CHAIN"
# Traffic to the host itself (its services on any address): DNS to Docker's resolver only.
iptables -C INPUT -i "$BRIDGE" -j DROP 2>/dev/null || {
  iptables -I INPUT -i "$BRIDGE" -j DROP
  iptables -I INPUT -i "$BRIDGE" -p udp --dport 53 -j ACCEPT
  iptables -I INPUT -i "$BRIDGE" -p tcp --dport 53 -j ACCEPT
}
# No IPv6 on the demo network: Docker bridges are IPv4-only unless enabled.
echo "demo egress rules active on $BRIDGE"
