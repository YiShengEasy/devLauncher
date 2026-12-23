#!/bin/bash
# Apply only to the dedicated DevLauncher coturn service. No credential
# handling, changes to the relay pool, global limit or bandwidth guard.
set -euo pipefail
cfg=/etc/coturn/turnserver.conf
[[ -f "$cfg" && ! -L "$cfg" ]]
grep -qx 'total-quota=12' "$cfg"
grep -qx 'max-bps=190000' "$cfg"
grep -qx 'bps-capacity=1140000' "$cfg"
[[ $(grep -c '^user-quota=' "$cfg") -eq 1 ]]
grep -Eq '^user-quota=(6|8)$' "$cfg"
if grep -q '^max-allocate-lifetime=' "$cfg"; then
  grep -qx 'max-allocate-lifetime=120' "$cfg"
  [[ $(grep -c '^max-allocate-lifetime=' "$cfg") -eq 1 ]]
fi
systemctl is-active --quiet devlauncher-turn-guard
systemctl is-active --quiet coturn
verify() {
  systemctl is-active --quiet coturn &&
  ss -H -lun 'sport = :3478' | grep -q . &&
  ss -H -ltn 'sport = :3478' | grep -q . &&
  ss -H -ltn 'sport = :5349' | grep -q .
}
verify
if grep -qx 'user-quota=8' "$cfg" && grep -qx 'max-allocate-lifetime=120' "$cfg"; then
  echo 'Allocation policy already active'
  exit 0
fi
if [[ ${1:-} == --check ]]; then
  echo 'Allocation preflight passed'
  exit 0
fi
[[ $# == 0 ]]
umask 077
dir=$(mktemp -d /etc/coturn/allocation-policy.XXXXXXXX)
cp -a "$cfg" "$dir/previous"
cp -a "$cfg" "$dir/next"
# A single device can have more candidates than its counterpart on a
# handover. Keep total allocations bounded and cap requested lifetimes.
sed 's/^user-quota=6$/user-quota=8/' "$cfg" > "$dir/next"
if ! grep -q '^max-allocate-lifetime=' "$dir/next"; then
  printf '\nmax-allocate-lifetime=120\n' >> "$dir/next"
fi
rollback() {
  trap - ERR
  cp -a "$dir/previous" "$cfg"
  systemctl restart coturn
  echo 'Restored previous allocation policy' >&2
  exit 1
}
trap rollback ERR
mv "$dir/next" "$cfg"
systemctl restart coturn
for i in {1..12}; do
  if verify; then
    echo 'Allocation policy active. UDP, TCP and TLS listeners ready'
    echo "Rollback copy in $dir"
    exit 0
  fi
  sleep 1
done
rollback
