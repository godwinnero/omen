#!/usr/bin/env bash
set -u
cd "$(dirname "$0")/.."
K="kubectl --context kind-omen"
T=$(mktemp -d)
export OMEN_HOME="$T/state"
F="$T/k8s.nero"
cp examples/k8s.nero examples/k8s_schemas.nero "$T/"
sed -i 's/\["dev", "staging", "prod"\]/["t1", "t2"]/' "$F"
grep -q '\["t1", "t2"\]' "$F" || { echo "could not rename test envs"; exit 1; }
trap '$K delete deploy,svc web-t1 web-t2 web-t3 --ignore-not-found >/dev/null; rm -rf "$T"' EXIT

fail=0
check() { # name, expected exit code, command
    bash -c "$3" >"$T/log" 2>&1
    got=$?
    if [ "$got" = "$2" ]; then echo "ok   $1"
    else echo "FAIL $1 (exit $got, wanted $2)"; cat "$T/log"; fail=1; fi
}
replicas="$K get deploy web-t1 -o jsonpath={.spec.replicas}"

check "reject path traversal context" 2 "./omen --context ../escape plan $F"
check "reject path traversal app name" 2 "./omen --name ../escape plan $F"
check "plan shows new resources"  1 "./omen plan $F"
check "saying no cancels"         1 "echo no | ./omen apply $F"
check "nothing was created"       1 "$K get deploy web-t1"
check "apply deploys"             0 "echo yes | ./omen apply $F"
check "state root is private"      0 "test \$(stat -c %a $OMEN_HOME) = 700"
check "app state is private"       0 "test \$(stat -c %a $OMEN_HOME/kind-omen/k8s) = 700"
check "saved YAML is private"      0 "test \$(stat -c %a $OMEN_HOME/kind-omen/k8s/current.yaml) = 600"
check "plan is clean after apply" 0 "./omen plan $F"
$K scale deploy/web-t1 --replicas=2 >/dev/null
check "plan detects drift"        1 "./omen plan $F"
check "apply fixes drift"         0 "echo yes | ./omen apply $F"
check "replicas back to 1"        0 "test \$($replicas) = 1"
sed -i 's/else { 1 }/else { 2 }/' "$F"
check "apply ships a change"      0 "echo yes | ./omen apply $F"
check "replicas now 2"            0 "test \$($replicas) = 2"
sed -i 's/\["t1", "t2"\]/["t1"]/' "$F"
check "apply deletes t2"          0 "echo yes | ./omen apply $F"
check "t2 is gone"                1 "$K get deploy web-t2"

sed -i 's/^  name: web-t1$/&\n  namespace: default/' "$OMEN_HOME/kind-omen/k8s/current.yaml"
check "explicit namespace is the same resource" 0 "./omen plan $F"

cp "$F" "$T/good.nero"; cp "$T/k8s_schemas.nero" "$T/good_schemas"
sed -i 's/\["t1"\]/["t1", "t3"]/' "$F"
sed -i 's/omen-example-web:1\.0\.0/omen-example-web:missing/' "$F" "$T/k8s_schemas.nero"
check "failed rollout is reported"  2 "echo yes | ./omen apply $F"
cp "$T/good.nero" "$F"; cp "$T/good_schemas" "$T/k8s_schemas.nero"
check "apply cleans up after failure" 0 "echo yes | ./omen apply $F"
check "t3 is gone"                  1 "$K get deploy web-t3"

sed -i 's/else { 2 }/else { 3 }/' "$F"
check "apply a new version"   0 "echo yes | ./omen apply $F"
prev=$(./omen history "$F" | tail -n 2 | head -n 1 | awk '{print $1}')
check "rollback works"        0 "echo yes | ./omen rollback $F $prev"
check "replicas back to 2"    0 "test \$($replicas) = 2"
check "second run is locked"  2 "flock $OMEN_HOME/kind-omen/k8s/lock ./omen apply $F"
exit $fail
