# Omen

Omen is a small deployment tool for [n+](https://github.com/godwinnero/nero-lang) configuration files. It renders `.nero` configs as Kubernetes YAML, compares the result with a cluster, and applies changes after an explicit confirmation. The CLI is written in C++ and uses `kubectl` to communicate with Kubernetes.

## What it does

- `plan` previews changes between a config and the live cluster, including changes made outside Omen.
- `apply` asks for confirmation, applies the config, waits for rollouts, removes resources previously tracked by Omen but omitted from the config, and saves state.
- `history` lists saved applied versions.
- `rollback` previews and restores a saved config version through the same reconciliation process.
- Context and app names keep state separate for different clusters and deployments.

Omen compares fields described by the config. It does not claim ownership of every field on a Kubernetes object.

## Requirements

- A C++17 compiler and `make`
- The `nero` executable on `PATH`
- `kubectl` configured for the target cluster
- Docker and [kind](https://kind.sigs.k8s.io/) for the local cluster walkthrough below
- Node.js and npm if you want to run the dashboard

## Build and run

Build the CLI from the repository root:

```sh
make
```

Create a local cluster and deploy the example app:

```sh
kind create cluster --name omen
docker build -t nero-demo-web:1.0.0 examples/k8s_app
kind load docker-image nero-demo-web:1.0.0 --name omen
./omen plan examples/k8s.nero
./omen apply examples/k8s.nero
```

The example config emits a Deployment and Service for `dev`, `staging`, and `prod`. It chooses replica counts by environment and reads image settings from `K8S_IMAGE` and `K8S_IMAGE_PULL_POLICY`.

## CLI commands

```text
omen [--context CONTEXT] [--name NAME] plan|apply|history FILE.nero
omen [--context CONTEXT] [--name NAME] rollback FILE.nero VERSION
```

For example, preview the example config, deploy it to the default context, then inspect saved versions:

```sh
./omen plan examples/k8s.nero
./omen apply examples/k8s.nero
./omen history examples/k8s.nero
./omen rollback examples/k8s.nero 1
```

The default context is `kind-omen`. By default, Omen uses the source file name as the app name. `--context` selects the Kubernetes context and `--name` overrides the state name:

```sh
./omen --context kind-omen --name web-prod plan examples/k8s.nero
```

`plan` uses exit code `0` for no changes, `1` when it finds changes, and `2` for an error. `apply` and `rollback` ask for an explicit `yes` before changing the cluster.

## Understanding a plan

Omen runs the config through `nero`, compares the rendered YAML with the live cluster using `kubectl diff`, then compares the config with Omen’s last applied state to identify tracked resources that were removed from the config. If resources would be deleted, the plan includes `will delete:` lines.

For example, if a Deployment was scaled to two replicas directly in the cluster while the config asks for five, the plan shows the difference. Omen leaves the cluster unchanged until you confirm `apply`.

## State, history, and rollback

Omen saves local state under:

```text
${OMEN_HOME:-~/.omen}/<context>/<name>/
```

Each app directory contains the source config path, the current applied YAML, a list of tracked resources, and saved YAML versions under `history/`. The file name is the default app name; `--name` selects a different one.

History versions are snapshots of applied config. Rollback restores a saved Kubernetes configuration; it does not restore persistent data or previous container image contents. Review the rollback preview before confirming it.

## Dashboard

The optional local dashboard shows Omen apps, their plan status and tracked resources. Search filters by app name, Kubernetes context, config source path, or plan status; press `/` to focus the field. The header toggle switches between light and dark themes. App and plan state refreshes in the background every 30 seconds.

Open an app to inspect its proposed changes, edit its source `.nero` config, or browse saved history. Saving a config writes it to the recorded source file and invalidates the old plan. Run **Re-plan** to review a fresh diff before applying. Rollback previews show the cluster changes before the existing confirmation flow can proceed. Leaving the editor with unsaved text asks before discarding it.

### Start it

Build Omen and make sure the target Kubernetes context is available to `kubectl`. Then, from the repository root:

```sh
cd dashboard
npm install
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The development command starts the API and Vite UI together. The API defaults to port `4179`; Vite proxies `/api` requests to it.

### Dashboard settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `OMEN_HOME` | `~/.omen` | State directory scanned for apps |
| `OMEN_BIN` | `omen` | Omen executable used for plans and actions |
| `OMEN_DASHBOARD_PORT` | `4179` | Local API port; Vite uses the same value for its proxy |

For a non-default executable, set `OMEN_BIN` before starting the dev command. For example:

```sh
OMEN_BIN="$PWD/../omen" npm run dev
```

The API and Vite bind to loopback. The API rejects requests with non-loopback Host or Origin values. It reads the existing Omen state directories; deploy or apply an app with the CLI first if it is not listed. The app status shown in the dashboard comes from running `omen plan` for that app.

Before an apply or rollback, the dashboard shows a plan and asks you to confirm the named context. The API runs the plan again immediately before it answers Omen’s confirmation prompt. If the result changed, it stops and returns the updated diff for review instead of sending `yes`. Only one action can run for the same app at a time.

### Build and tests

From `dashboard/`:

```sh
npm run build
npm test
```

The build type-checks the server and client before producing the Vite bundle. Dashboard tests cover state parsing, safe context/name validation, plan status mapping, navigation and keyboard tab switching, config saves, and API failure messaging.

## Example config

The example uses a helper to choose replicas for each environment and emits a Deployment and Service:

```nero
fn replicas_for(env: str) -> int {
    return if env == "prod" { 5 } else if env == "staging" { 2 } else { 1 }
}

for env in ["dev", "staging", "prod"] {
    emit deployment("web", env, image, pull_policy, replicas_for(env))
    emit service("web", env)
}
```

See [`examples/k8s.nero`](examples/k8s.nero) for the complete typed resource definitions, probes, labels, and container settings.

## Known limits

- Drift detection covers only fields present in the config.
- Rollback restores configuration, not data or overwritten image tags.
- Omen’s action lock is local to one machine; it does not coordinate separate Omen processes on other machines.
- If a config file is renamed, pass the previous state name with `--name` to keep using that app’s history.
- The dashboard is a local development interface and binds only to loopback.

## End-to-end CLI check

With the required tools and a configured cluster, run:

```sh
make
tests/e2e.sh
```
