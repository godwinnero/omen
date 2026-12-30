# Omen

A small deploy tool for [n+](https://github.com/godwinnero/nero-lang) configs, written in C++. It drives `kubectl` against a local `kind` cluster.

## Why
I built it for fun.

## What it does
- `omen plan file.nero`: shows what would change, including manual edits to the cluster
- `omen apply file.nero`: asks first, applies, waits for rollouts, deletes what you removed

## Setup
You need Docker, kind, kubectl, g++, make and `nero` on your PATH.

    kind create cluster --name omen
    docker build -t nero-demo-web:1.0.0 demo
    kind load docker-image nero-demo-web:1.0.0 --name omen
    make
    ./omen apply examples/k8s.nero

## Example: catching drift
Production was scaled to 2 by hand (output trimmed):

    $ ./omen apply examples/k8s.nero
    -  replicas: 2
    +  replicas: 5
    apply these changes? (yes/no) no
    cancelled

## Config
One definition produces every environment. From `examples/k8s.nero`:

    return if env == "prod" { 5 } else if env == "staging" { 2 } else { 1 }

    for env in ["dev", "staging", "prod"] {

## How it works
1. `nero` turns the config into Kubernetes YAML.
2. `kubectl diff` compares it with the live cluster.
3. Omen compares it with the last applied YAML to find removed resources.
4. After you confirm, it applies, waits for rollouts, deletes and saves state.

## Tests
    make && tests/e2e.sh

## History and rollback
    omen history examples/k8s.nero
    omen rollback examples/k8s.nero 1

State lives in `~/.omen/<context>/<name>`. The name is the file name; override it with `--name`, and pick a cluster with `--context` (default `kind-omen`).

## Limits
- Rollback restores Kubernetes config only, not data or overwritten image tags
- Drift detection covers only fields the config sets
- Locks are local to one machine
- After renaming a config, pass `--name <old name>`
