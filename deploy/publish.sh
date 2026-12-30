#!/bin/bash
# Target is provisioned once with a rainbow system user, Node, TLS and /etc/rainbow/partner.env.
set -euo pipefail
cd "$(dirname "$0")/.."
host=${1:-korilin-server}
release=/opt/rainbow/releases/$(date -u +%Y%m%dT%H%M%SZ)
COPYFILE_DISABLE=1 tar --no-xattrs -czf - deploy shared public/art partner-server/{*.mjs,public,runtime,companion,memory,node_modules/ws,node_modules/@js-temporal/polyfill,node_modules/jsbi,package.json} |
ssh -o BatchMode=yes "$host" "set -e; mkdir -p '$release'; tar --no-same-owner -xzf - -C '$release'; chmod -R u=rwX,go=rX '$release'"
ssh -o BatchMode=yes "$host" "cd '$release' && bash -se" <<'REMOTE'
set -euo pipefail
prev=$(readlink /opt/rainbow/current || :)
install -m 0644 deploy/rainbow.service /etc/systemd/system/rainbow.service
rm -f /usr/local/sbin/rainbow-pair
cp /etc/nginx/conf.d/rainbow.conf /etc/rainbow/previous.conf
install -m 0644 deploy/rainbow.conf /etc/nginx/conf.d/rainbow.conf
if ! nginx -t; then cp /etc/rainbow/previous.conf /etc/nginx/conf.d/rainbow.conf; exit 1; fi
ln -sfn "$PWD" /opt/rainbow/next
mv -Tf /opt/rainbow/next /opt/rainbow/current
systemctl daemon-reload
systemctl enable rainbow
systemctl restart rainbow
for i in {1..15}; do
  sleep 1
  if curl -fsS http://127.0.0.1:47821/health; then systemctl reload nginx; echo; echo "$PWD"; exit 0; fi
done
cp /etc/rainbow/previous.conf /etc/nginx/conf.d/rainbow.conf
if [[ -n "$prev" ]]; then
  ln -sfn "$prev" /opt/rainbow/current
  install -m 0644 "$prev/deploy/rainbow.service" /etc/systemd/system/rainbow.service
  systemctl daemon-reload
  systemctl restart rainbow
fi
exit 1
REMOTE
