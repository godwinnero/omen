#!/usr/bin/env bash
cd "$(dirname "$0")/.."
export KUBECTL_EXTERNAL_DIFF="diff -U0 -N"
F=examples/k8s.nero
BACKUP=$(mktemp)
cp "$F" "$BACKUP" || exit 1
cleanup() {
    cp "$BACKUP" "$F"
    rm -f "$BACKUP"
}
trap cleanup EXIT

step() { echo; read -rp "# $1 (Enter)"; }
show() { echo "\$ $*"; "$@"; }

echo yes | ./omen apply "$F" >/dev/null || exit 1
good=$(./omen history "$F" | awk '/current/ {n=$1} END {print n}')
clear

step "Everything is in sync"
show ./omen plan "$F"

step "Someone scales prod by hand"
show kubectl --context kind-omen scale deploy/web-prod --replicas=2

step "Omen catches it and fixes it"
show ./omen apply "$F"

step "Change the config: prod goes from 5 replicas to 3"
sed -i 's/{ 5 }/{ 3 }/' "$F"
show ./omen apply "$F"

step "Roll back to the previous version"
show ./omen history "$F"
show ./omen rollback "$F" "$good"
show kubectl --context kind-omen get deploy
