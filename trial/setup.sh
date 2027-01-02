#!/bin/bash
# setup.sh <none|found>: made-up vendors, a made-up GitHub and a counter on Anthropic's addresses on this throw-away Mac,
# and whether there is a Node.js that the app could find.
. "$(dirname "$0")/lib.sh"
set -u
part "This Mac"
run sw_vers; run sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize; run csrutil status
say "session: $(launchctl managername), user $(id -un)"
run /usr/bin/curl --version; say "first curl in the PATH: $(command -v curl)"; run curl --version
run xcrun swiftc -O "$T/ax.swift" -o "$AX" || { result WRONG rig "the click tool does not compile"; exit 1; }
run "$AX" check; run "$AX" windows
picture 00-before
say "in the home before: $(ls -A "$HOME" | tr '\n' ' ')"
say "AI tools before: $(ls -d "$HOME/.claude" "$HOME/.claude.json" "$HOME/.codex" "$HOME/.kimi-code" "$HUB" "$APP" /opt/homebrew/bin/claude /usr/local/bin/claude "$HOME/.local/bin/claude" 2>/dev/null | tr '\n' ' ')"

part "Node.js"
cp "$(ls -d "${RUNNER_TOOL_CACHE:-$HOME/hostedtoolcache}"/node/24.*/arm64/bin/node | tail -1)" "$NODE" && say "the rig's own: $("$NODE" --version)"
say "the app could find: $(node_places | tr '\n' ' ')"
if [ "$1" = none ]; then hide_node; fi

part "Made-up servers"
cd "$RIG" || exit 1
printf '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Made-up authority of a trial\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n' > ca.cnf
printf '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Made-up servers\n' > server.cnf
printf 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\nsubjectAltName=DNS:chatgpt.com,DNS:api.kimi.com,DNS:github.com,DNS:api.github.com,DNS:release-assets.githubusercontent.com,DNS:sync.first-start.test,DNS:github.first-start.test\n' > server.ext
{
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 30 -sha256 -config ca.cnf -extensions ca -keyout ca.key -out ca.pem &&
  /usr/bin/openssl req -newkey rsa:2048 -nodes -config server.cnf -keyout server.key -out server.csr &&
  /usr/bin/openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 30 -sha256 -extfile server.ext -out server.crt
} > openssl.out 2>&1 || cat openssl.out
sudo security authorizationdb write com.apple.trust-settings.admin allow > /dev/null 2>&1
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.pem && say "the made-up authority is trusted on this Mac"
cat ca.pem | sudo tee -a /etc/ssl/cert.pem > /dev/null
cp "$T/answers.json" answers.json; echo '{ "version": "0.0.0", "zip": "/dev/null" }' > offer.json
for n in 66 67 68 69; do sudo ifconfig lo0 alias 127.0.0.$n up; done
sudo tee -a /etc/hosts > /dev/null <<'HOSTS'

127.0.0.1 chatgpt.com api.kimi.com # made-up vendors
127.0.0.68 sync.first-start.test github.first-start.test # made-up service, under names that exist nowhere: see the warning in lib.sh
127.0.0.66 anthropic.com www.anthropic.com api.anthropic.com console.anthropic.com statsig.anthropic.com docs.anthropic.com mcp-proxy.anthropic.com support.anthropic.com # a dead end
127.0.0.66 claude.ai www.claude.ai downloads.claude.ai api.claude.ai a-api.claude.ai assets-proxy.claude.ai # a dead end
127.0.0.66 claude.com www.claude.com code.claude.com platform.claude.com support.claude.com docs.claude.com # a dead end
HOSTS
sudo mkdir -p /etc/resolver; for d in anthropic.com claude.ai claude.com; do echo "nameserver 127.0.0.66" | sudo tee "/etc/resolver/$d" > /dev/null; done
echo "nameserver 127.0.0.69" | sudo tee /etc/resolver/first-start.test > /dev/null
# The made-up names have an address for IPv4 only. With a way out over IPv6 a question could reach the real one.
if route -n get -inet6 default > /dev/null 2>&1; then
  networksetup -listallnetworkservices | tail -n +2 | grep -v '^\*' | while read -r s; do sudo networksetup -setv6off "$s"; done; say "IPv6 switched off"
else say "no way out over IPv6"; fi
flush_names
: > requests.log; : > names.log; : > anthropic.log; : > dns.log; chmod 666 requests.log names.log
sudo env GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted nohup "$NODE" "$T/servers.mjs" "$RIG" > servers.out 2>&1 < /dev/null &
WAN=$(route -n get default | awk '/interface:/ { print $2 }')
sudo nohup /usr/sbin/tcpdump -l -n -i lo0 'host 127.0.0.66' >> anthropic.log 2> tcpdump-lo.out < /dev/null &
sudo nohup /usr/sbin/tcpdump -l -n -i "$WAN" 'port 53' >> dns.log 2> tcpdump-wan.out < /dev/null &
launchctl setenv NODE_EXTRA_CA_CERTS "$RIG/ca.pem" || sudo launchctl asuser "$(id -u)" launchctl setenv NODE_EXTRA_CA_CERTS "$RIG/ca.pem"
sleep 3; cat servers.out
say "variable of the session: $(launchctl getenv NODE_EXTRA_CA_CERTS | sed "s|$RUNNER_TEMP|<temp>|")"
say "curl asks the made-up vendor: $(person /usr/bin/curl -s -m 10 -o /dev/null -w '%{http_code}' https://chatgpt.com/backend-api/wham/usage)"
say "Node.js asks it: $(person "$NODE" -e 'fetch("https://api.kimi.com/coding/v1/usages", { signal: AbortSignal.timeout(10000) }).then(r => console.log(r.status), e => console.log(String(e.cause ?? e)))')"
run "$AX" get https://chatgpt.com/backend-api/wham/usage

part "The counter on Anthropic's addresses"
for name in anthropic.com api.anthropic.com console.anthropic.com claude.ai claude.com platform.claude.com; do
  say "$name -> $(limit 20 dscacheutil -q host -a name "$name" | awk '/ip_address:/ { print $2 }' | tr '\n' ' ')"
done
say "names asked for there by these questions: $(wc -l < names.log | tr -d ' ')"; before=$(anthropic_count); nc -z -w 1 127.0.0.66 443 2>/dev/null; sleep 1.5; after=$(anthropic_count)
if [ "$after" -gt "$before" ]; then say "it works: one knock at 127.0.0.66, by number, was written down ($before, then $after lines)"; else result WRONG rig "the counter does not count"; fi
# A name of theirs that is in no list ends there too, as a question for its address.
limit 20 dscacheutil -q host -a name "not-in-the-list.anthropic.com" > /dev/null; sleep 1; say "a name that is in no list: $(grep -c not-in-the-list names.log) questions written down"
sleep 2; : > anthropic.log; : > names.log; : > requests.log; sleep 1; say "set to 0: $(anthropic_count) packets, $(wc -l < names.log | tr -d ' ') names"
touch "$RIG/started"
exit 0
