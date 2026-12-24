#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
die() { echo "$*" >&2; exit 1; }
files=(-f compose.yaml)
compose() { docker compose --env-file .env "${files[@]}" "$@"; }
mode=${1:-up}
case "$mode" in
  up|check|renew|status|bootstrap|sync-key|compose) ;;
  *) die "Usage: ./deploy.sh [up|check|renew|status|bootstrap|sync-key|compose]" ;;
esac
if [[ ! -e .env ]]; then
  [[ $mode == up && -t 0 ]] || die 'Copy .env.example to .env and configure your hosts first.'
  read -rp 'Domain suffix (default: domain mode; leave blank for public IPv4 only): ' suffix
  suggested=$(hostname -I 2>/dev/null | tr ' ' '\n' | awk -F. 'NF==4 && $1!=10 && $1!=127 && $1!=0 && $1<224 && !($1==192 && $2==168) && !($1==172 && $2>=16 && $2<=31) && !($1==100 && $2>=64 && $2<=127) && !($1==169 && $2==254) {print; exit}' || true)
  read -rp "Public IPv4${suggested:+ [$suggested]}: " ip
  ip=${ip:-$suggested}
  read -rp 'ACME email (blank only for existing PEMs): ' mail
  [[ $suffix =~ ^[a-z0-9.-]*$ && $ip =~ ^[0-9.]+$ && $mail =~ ^[a-zA-Z0-9._+@-]*$ ]] || die 'Invalid input'
  printf '%s\n' "CONNECT_HOST=${suffix:+connect.$suffix}" "REMOTE_HOST=${suffix:+remote.$suffix}" "TURN_HOST=${suffix:+turn.$suffix}" \
    "PUBLIC_IP=$ip" "ACME_EMAIL=$mail" 'POSTGRES_PASSWORD=' > .env
fi
chmod 600 .env
unset CONNECT_HOST REMOTE_HOST TURN_HOST PUBLIC_IP ACME_EMAIL POSTGRES_PASSWORD BRIDGE_PREFIX TURN_BYTES_PER_SECOND
while IFS= read -r line || [[ -n $line ]]; do
  [[ -z $line || $line == '#'* ]] && continue
  [[ $line =~ ^(CONNECT_HOST|REMOTE_HOST|TURN_HOST|PUBLIC_IP|ACME_EMAIL|POSTGRES_PASSWORD|BRIDGE_PREFIX|TURN_BYTES_PER_SECOND)=([a-zA-Z0-9._+@-]*)$ ]] || die 'Invalid .env line. Use plain KEY=value.'
  name=${BASH_REMATCH[1]}
  [[ -z ${!name+x} ]] || die "Duplicate $name"
  export "$line"
done < .env
valid_ip() {
  [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local octet
  for octet in ${1//./ }; do
    [[ $octet == 0 || $octet != 0* ]] && ((10#$octet <= 255)) || return 1
  done
}
valid_ip "${PUBLIC_IP:-}" && [[ $PUBLIC_IP != 192.0.2.1 ]] || die 'Configure PUBLIC_IP'
case "$PUBLIC_IP" in
  0.*|10.*|127.*|169.254.*|192.168.*) die 'A public IPv4 is required' ;;
esac
IFS=. read -r first second _ <<< "$PUBLIC_IP"
((first < 224 && !(first == 172 && second >= 16 && second <= 31) && !(first == 100 && second >= 64 && second <= 127))) || die 'A public IPv4 is required'
ip_only=0
if [[ -z ${CONNECT_HOST:-}${REMOTE_HOST:-}${TURN_HOST:-} ]]; then
  ip_only=1
  export CONNECT_HOST="$PUBLIC_IP:8443" REMOTE_HOST="$PUBLIC_IP" TURN_HOST="$PUBLIC_IP"
  files+=(-f compose.ip.yaml)
  echo "No domain configured. Using public IPv4 ($PUBLIC_IP), Connect port 8443." >&2
else
  for host in "${CONNECT_HOST:-}" "${REMOTE_HOST:-}" "${TURN_HOST:-}"; do
    [[ ${#host} -le 253 && $host =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$ ]] || die 'Invalid DNS name'
    [[ $host != *.example.org && $host != *.example.com ]] || die 'Replace example hostnames'
  done
  [[ $REMOTE_HOST != "$CONNECT_HOST" && $TURN_HOST != "$REMOTE_HOST" && $TURN_HOST != "$CONNECT_HOST" ]] || die 'Use three distinct names'
fi
if [[ -n ${ACME_EMAIL:-} ]]; then
  [[ $ACME_EMAIL =~ ^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]+$ && $ACME_EMAIL != *@example.org ]] || die 'Configure ACME_EMAIL'
fi
export TLS_OWNER="$(id -u):$(id -g)"
if [[ -n ${ACME_EMAIL:-} && ( ! -s .local/tls/fullchain.pem || -d .local/letsencrypt ) ]]; then
  files+=(--profile certificates)
  automatic=1
else
  automatic=0
fi
valid_ip "${BRIDGE_PREFIX:-172.29.187}.10" || die 'Invalid BRIDGE_PREFIX'
[[ ${TURN_BYTES_PER_SECOND:-250000} =~ ^[1-9][0-9]{4,8}$ ]] || die 'Invalid byte rate'
if [[ -z ${POSTGRES_PASSWORD:-} ]]; then
  [[ $mode == up ]] || die 'Run ./deploy.sh up to initialize .env'
  POSTGRES_PASSWORD=$(openssl rand -hex 32)
  export POSTGRES_PASSWORD
  sed '/^POSTGRES_PASSWORD=/d' .env > .env.tmp
  printf '\nPOSTGRES_PASSWORD=%s\n' "$POSTGRES_PASSWORD" >> .env.tmp
  mv .env.tmp .env
fi
[[ $POSTGRES_PASSWORD =~ ^[a-zA-Z0-9_-]{24,}$ ]] || die 'Use at least 24 URL-safe password characters'
compose config -q
case "$mode" in
  compose) shift; compose "$@"; exit ;;
  status) compose ps; exit ;;
  bootstrap) compose exec -T connect /usr/local/bin/connect bootstrap; exit ;;
  sync-key) compose exec -T sync-api node -e 'fetch("http://127.0.0.1:8787/api/sync/keys",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}).then(async r=>{if(!r.ok) throw Error(r.status); console.log((await r.json()).syncKey)})'; exit ;;
esac
cert=.local/tls/fullchain.pem
key=.local/tls/privkey.pem
validate_tls() {
  openssl x509 -in "$cert" -checkend 0 -noout >/dev/null || die 'Invalid or expired certificate'
  if ((ip_only)); then
    openssl x509 -in "$cert" -noout -checkip "$PUBLIC_IP" | grep -q 'does match' || die "Certificate missing IP SAN for $PUBLIC_IP"
  else
    for host in "$CONNECT_HOST" "$REMOTE_HOST" "$TURN_HOST"; do
      openssl x509 -in "$cert" -noout -checkhost "$host" | grep -q 'does match' || die "Certificate missing $host"
    done
  fi
  [[ $(openssl pkey -in "$key" -passin pass: -pubout) == "$(openssl x509 -in "$cert" -pubkey -noout)" ]] || die 'TLS key mismatch'
}
if [[ $mode == check ]]; then
  validate_tls
  echo 'Configuration and certificate OK'
  exit
fi
mkdir -p .local/tls
if [[ $mode == renew ]]; then
  ((automatic)) || die 'This installation uses manually managed certificates'
  compose run --rm certbot once
  validate_tls
  exit
fi
if [[ ! -s $cert || ! -s $key ]] || { ((automatic)) && ! openssl x509 -in "$cert" -checkend 0 -noout >/dev/null; }; then
  ((automatic)) || die 'Provide ACME_EMAIL or install fullchain.pem and privkey.pem in .local/tls'
  mkdir -p .local/letsencrypt
  if [[ -n $(compose ps --status running -q gateway) ]]; then
    compose run --rm certbot once
  else
    compose run --rm -p 80:80 certbot first
  fi
fi
validate_tls
compose up -d --build --wait --wait-timeout 150
compose exec -T gateway nginx -s reload
echo "Remote web: https://$REMOTE_HOST/"
echo "Connect: https://$CONNECT_HOST/healthz"
echo 'First installation: run ./deploy.sh bootstrap in a private terminal.'
