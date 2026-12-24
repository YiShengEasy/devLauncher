#!/bin/sh
set -eu
export LC_ALL=C
# Only include the three public routing values in browser-readable configuration.
awk 'BEGIN {
    if (split(ENVIRON["PUBLIC_IP"], octets, "[.]") != 4) exit 1
    for (i=1; i<=4; ++i)
        if (octets[i] !~ /^(0|[1-9][0-9]?[0-9]?)$/ || octets[i]+0>255) exit 1
    # A single IP deployment still uses the same HTTPS origin and TLS checks.
    if (ENVIRON["REMOTE_HOST"] == ENVIRON["PUBLIC_IP"] &&
        ENVIRON["TURN_HOST"] == ENVIRON["PUBLIC_IP"]) exit 0
    for (i=1; i<=2; ++i) {
        host = ENVIRON[i == 1 ? "REMOTE_HOST" : "TURN_HOST"]
        n = split(host, labels, "[.]")
        if (length(host)>253 || n<2 || labels[n] !~ /^[a-z]/) exit 1
        for (j=1; j<=n; ++j)
            if (length(labels[j])>63 || labels[j] !~ /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/) exit 1
    }
}' || { echo "Expected PUBLIC_IP as IPv4 and both hosts as lowercase DNS names or both equal to PUBLIC_IP" >&2; exit 1; }
cat > "${1:-/usr/share/nginx/html/runtime-config.js}" <<END
window.devLauncherServer = Object.freeze({
  origin: "https://$REMOTE_HOST",
  turnHost: "$TURN_HOST",
  publicIP: "$PUBLIC_IP"
});
END
