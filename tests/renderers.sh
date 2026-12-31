#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."

T=$(mktemp -d)
trap 'python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$T"' EXIT
mkdir -p "$T/bin" "$T/overlay" "$T/chart"
printf 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: yaml-app\n' > "$T/app.yaml"
printf 'apiVersion: v1\nkind: Service\nmetadata:\n  name: yaml-short\n' > "$T/app.yml"
printf 'emit deployment("nero-app")\n' > "$T/app.nero"
printf 'resources: []\n' > "$T/overlay/kustomization.yaml"
printf 'apiVersion: v2\nname: demo\nversion: 1.0.0\n' > "$T/chart/Chart.yaml"

cat > "$T/bin/kubectl" <<'SH'
#!/bin/sh
case " $* " in
  *"jsonpath={..namespace}"*) printf qa ;;
  *"create --dry-run=client"*) printf 'apps/v1 Deployment demo qa\n' ;;
  *" kustomize "*)
    echo kustomize >> "$RENDER_LOG"
    for arg do source=$arg; done
    cat "$source"
    ;;
  *" diff -f "*)
    for arg do if [ "$previous" = "-f" ]; then manifest=$arg; fi; previous=$arg; done
    cat "$manifest" >> "$MANIFEST_LOG"
    exit 1
    ;;
  *) echo "unexpected kubectl args: $*" >&2; exit 2 ;;
esac
SH
cat > "$T/bin/nero" <<'SH'
#!/bin/sh
echo nero >> "$RENDER_LOG"
printf 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: nero-app\n'
SH
cat > "$T/bin/helm" <<'SH'
#!/bin/sh
echo "helm $*" >> "$RENDER_LOG"
printf 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: helm-app\n'
SH
chmod +x "$T/bin/kubectl" "$T/bin/nero" "$T/bin/helm"
export PATH="$T/bin:$PATH" OMEN_HOME="$T/state" RENDER_LOG="$T/render.log" MANIFEST_LOG="$T/manifests.log"

expect_changes() {
    local source=$1 name=$2 code
    if ./omen --context render-test --name "$name" plan "$source" >"$T/output" 2>&1; then code=0; else code=$?; fi
    if [ "$code" != 1 ]; then echo "FAIL $source returned $code"; cat "$T/output"; exit 1; fi
    echo "ok   renderer plan: $name"
}

expect_changes "$T/app.nero" nero-app
expect_changes "$T/app.yaml" yaml-app
expect_changes "$T/app.yml" yaml-short
expect_changes "$T/overlay" kustomize-app
expect_changes "$T/overlay/kustomization.yaml" kustomize-file-app
expect_changes "$T/chart" helm-app
expect_changes "$T/chart/Chart.yaml" helm-file-app

grep -qx nero "$RENDER_LOG"
test "$(grep -cx kustomize "$RENDER_LOG")" = 2
grep -q '^helm template helm-app .*--namespace qa --include-crds$' "$RENDER_LOG"
grep -q '^helm template helm-file-app .*--namespace qa --include-crds$' "$RENDER_LOG"
grep -q 'name: yaml-app' "$MANIFEST_LOG"
grep -q 'name: nero-app' "$MANIFEST_LOG"
grep -q 'name: helm-app' "$MANIFEST_LOG"
echo "ok   all config sources rendered to manifests for plan"
