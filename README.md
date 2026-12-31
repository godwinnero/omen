# Omen

Omen is a small Kubernetes deployment tool. It accepts [n+](https://github.com/godwinnero/nero-lang) `.nero` configs, raw YAML manifests, Kustomize sources, and Helm charts, renders them as Kubernetes YAML, compares the result with a cluster, and applies changes after an explicit confirmation. The CLI is written in C++ and uses `kubectl` to communicate with Kubernetes.

## What it does

- `plan` previews changes between a config and the live cluster, including changes made outside Omen.
- `apply` asks for confirmation, applies the config, waits for rollouts, removes resources previously tracked by Omen but omitted from the config, and saves state.
- `history` lists saved applied versions.
- `rollback` previews and restores a saved config version through the same reconciliation process.
- Context and app names keep state separate for different clusters and deployments.

Omen compares fields described by the config. It does not claim ownership of every field on a Kubernetes object.

## Requirements

- A C++17 compiler and `make`
- The `nero` executable on `PATH` for `.nero` configs
- `kubectl` configured for the target cluster
- `helm` on `PATH` when using a Helm chart (Kustomize is provided by `kubectl kustomize`)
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
docker build -t omen-example-web:1.0.0 tests/fixtures/web
kind load docker-image omen-example-web:1.0.0 --name omen
./omen plan examples/k8s.nero
./omen apply examples/k8s.nero
```

The example config emits a Deployment and Service for `dev`, `staging`, and `prod`. It chooses replica counts by environment and reads image settings from `K8S_IMAGE` and `K8S_IMAGE_PULL_POLICY`.
The tiny HTTP server under `tests/fixtures/web` is only a local walkthrough and CI fixture; it is not part of Omen or intended as a production workload. Replace `K8S_IMAGE` with your own registry image for real deployments.

## CLI commands

```text
omen [--context CONTEXT] [--name NAME] [--environment ENV] plan|apply|history CONFIG_SOURCE
omen [--context CONTEXT] [--name NAME] [--environment ENV] rollback CONFIG_SOURCE VERSION
```

For example, preview the example config, deploy it to the default context, then inspect saved versions:

```sh
./omen plan examples/k8s.nero
./omen apply examples/k8s.nero
./omen history examples/k8s.nero
./omen rollback examples/k8s.nero 1
```

For the local kind walkthrough, the default context is `kind-omen`. For cloud or production clusters, pass `--context` explicitly. Omen uses the source file or directory name as the app name by default; `--name` overrides the state name. `--environment` sets `K8S_TARGET_ENV` while evaluating a `.nero` config:

```sh
./omen --context kind-omen --name web-prod --environment prod plan examples/k8s.nero
```

`CONFIG_SOURCE` can be a `.nero`, `.yaml`, or `.yml` file, a Kustomize directory (or its `kustomization.yaml` file), or a Helm chart directory (or its `Chart.yaml` file). YAML is passed directly to Kubernetes. Kustomize is rendered with `kubectl kustomize`; Helm is rendered with `helm template` using the Omen app name, the context namespace, and the chart’s default values. Omen does not currently expose Helm values overrides.

`--environment` applies to `.nero` configs and sets `K8S_TARGET_ENV`. `plan` uses exit code `0` for no changes, `1` when it finds changes, and `2` for an error. `apply` and `rollback` ask for an explicit `yes` before changing the cluster.

## Connect to a cloud Kubernetes cluster

Omen uses Kubernetes contexts from `kubectl`'s kubeconfig. It does not need a separate Omen cloud account or provider integration: the provider CLI creates or updates kubeconfig credentials, and Omen invokes `kubectl` with the context you select. The config format (`.nero`, YAML, Kustomize, or Helm) is independent of the cluster provider.

Use a workstation or runner that has `kubectl`, the relevant provider CLI, valid provider credentials, and network access to the cluster API endpoint. Your identity also needs Kubernetes permissions for the resources Omen will plan and manage. Private clusters require network access through the provider's VPN, bastion, or private network. Keep the provider's credential helpers available to the same OS user and environment that runs Omen or the dashboard.

### Amazon EKS

1. Install AWS CLI v2 and `kubectl`, then authenticate with the AWS profile or role that has access to the cluster. Check the identity and region:

   ```sh
   aws sts get-caller-identity --profile prod
   aws configure get region --profile prod
   ```

2. Create or update the kubeconfig entry. Replace the region and cluster name. `--alias` gives the context a short, clear name in Omen:

   ```sh
   aws eks update-kubeconfig \
     --region us-east-1 \
     --name prod-cluster \
     --profile prod \
     --alias prod-eks
   ```

   If kubectl authentication must assume a particular IAM role, add `--role-arn arn:aws:iam::123456789012:role/ClusterAccessRole`.

3. Confirm the context exists and that your identity can reach the API:

   ```sh
   kubectl config get-contexts -o name
   kubectl --context prod-eks get namespaces
   ```

4. Select `prod-eks` in the dashboard's **Target Kubernetes cluster** dropdown, or pass it to the CLI. Start with a plan:

   ```sh
   ./omen --context prod-eks --name web-prod plan ./deploy/web.yaml
   ```

AWS needs permission to describe the cluster when generating kubeconfig, and the selected IAM identity must be authorized for Kubernetes access. `update-kubeconfig` writes to the active kubeconfig file and changes its current context; Omen's explicit `--context` selection avoids relying on that current-context setting. See the [EKS kubeconfig guide](https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html) and [AWS CLI command reference](https://docs.aws.amazon.com/cli/latest/reference/eks/update-kubeconfig.html).

### Google Kubernetes Engine (GKE)

1. Install Google Cloud CLI and `kubectl`, then authenticate and select the project:

   ```sh
   gcloud auth login
   gcloud config set project PROJECT_ID
   ```

2. Install the GKE kubectl authentication plugin if it is not already available, then verify it:

   ```sh
   gcloud components install gke-gcloud-auth-plugin
   gke-gcloud-auth-plugin --version
   ```

   If your Google Cloud CLI was installed through a system package manager, install the plugin using that package manager's Google Cloud CLI plugin package instead.

3. Fetch credentials for the cluster. Use its region for a regional cluster or its zone for a zonal cluster:

   ```sh
   gcloud container clusters get-credentials prod-cluster \
     --location us-central1
   ```

4. Copy the exact context name from the list, then verify access (the generated name commonly includes project, location, and cluster):

   ```sh
   kubectl config get-contexts -o name
   kubectl --context 'gke_PROJECT_ID_us-central1_prod-cluster' get namespaces
   ```

5. Select that exact context in the dashboard or pass it to Omen:

   ```sh
   ./omen --context 'gke_PROJECT_ID_us-central1_prod-cluster' --name web-prod plan ./deploy/web.yaml
   ```

The identity needs permission to retrieve cluster details and permission to access the Kubernetes resources it manages. Private control planes require network access from the machine running Omen. See [GKE kubectl access setup](https://cloud.google.com/kubernetes-engine/docs/how-to/cluster-access-for-kubectl).

### Azure Kubernetes Service (AKS)

1. Install Azure CLI and `kubectl`, sign in, and select the subscription that contains the cluster:

   ```sh
   az login
   az account set --subscription SUBSCRIPTION_ID
   az account show
   ```

2. Get normal user credentials and merge them into kubeconfig:

   ```sh
   az aks get-credentials \
     --resource-group prod-resource-group \
     --name prod-cluster
   ```

   Use the normal user credentials by default. `--admin` requests cluster-admin credentials and should only be used when your administrator specifically requires it and has granted the corresponding role.

3. Find the context name and verify that your account can reach the cluster:

   ```sh
   kubectl config get-contexts -o name
   kubectl --context prod-cluster get namespaces
   ```

   If the context name differs, use the exact name printed by `kubectl config get-contexts -o name`.

4. Select the context in the dashboard or pass it to Omen explicitly:

   ```sh
   ./omen --context prod-cluster --name web-prod plan ./deploy/web.yaml
   ```

Your Azure identity needs permission to retrieve user credentials and Kubernetes permissions for the resources Omen manages. See the [AKS get-credentials command](https://learn.microsoft.com/en-us/cli/azure/aks#az-aks-get-credentials) and [AKS kubeconfig access guide](https://learn.microsoft.com/en-us/azure/aks/control-kubeconfig-access).

### Use the context in the dashboard

Start the dashboard on the machine where the provider CLI, `kubectl`, kubeconfig, and credentials are configured. Omen lists contexts by running `kubectl config get-contexts -o name`. In **Add app**, choose the desired context explicitly; the dashboard does not assume `kind-omen` or whichever context is current. Add a `.nero`, YAML, Kustomize, or Helm source, inspect the plan, and use the existing confirmation flow to apply it. Registration itself only plans and does not change the cluster.

If a context is missing, run the provider's credential command again and check `kubectl config get-contexts -o name`. If `kubectl --context <context> get namespaces` fails, fix credentials, RBAC, or network access before using Omen. A valid context alone does not grant permission to deploy.

## Understanding a plan

Omen renders the selected source to Kubernetes YAML, compares it with the live cluster using `kubectl diff`, then compares it with Omen’s last applied state to identify tracked resources that were removed from the config. If resources would be deleted, the plan includes `will delete:` lines.

For example, if a Deployment was scaled to two replicas directly in the cluster while the config asks for five, the plan shows the difference. Omen leaves the cluster unchanged until you confirm `apply`.

## State, history, and rollback

Omen saves local state under:

```text
${OMEN_HOME:-~/.omen}/<context-key>/<name>/
```

Each app directory contains the source config path, the current applied YAML, a list of tracked resources, and saved YAML versions under `history/`. Ordinary context names are used directly for `<context-key>`; contexts containing ARN punctuation or other unsafe path characters are stored under a reversible hex key. The source file or directory name is the default app name; `--name` selects a different one.

New state roots and Omen context/app directories are owner-only; when `OMEN_HOME` already exists, Omen preserves that root directory’s permissions. Saved YAML and state files are owner-readable and owner-writable so other local accounts cannot read configuration or secret values stored in snapshots.

History versions are snapshots of applied config. Rollback restores a saved Kubernetes configuration; it does not restore persistent data or previous container image contents. Review the rollback preview before confirming it.

## Dashboard

The optional local dashboard shows Omen apps, their plan status and tracked resources. Search filters by app name, Kubernetes context, config source path, or plan status; press `/` to focus the field. The header toggle switches between light and dark themes. App and plan state refreshes in the background every 30 seconds.

Use **Add app** to register a `.nero` or YAML file, Kustomize directory, or Helm chart against an explicitly selected kubeconfig context. For EKS, GKE, and AKS setup steps, see [Connect to a cloud Kubernetes cluster](#connect-to-a-cloud-kubernetes-cluster). `.nero` apps also choose a target environment, passed to n+ as `K8S_TARGET_ENV`; the kubeconfig context selects the cluster independently. Registration runs a plan and does not apply resources. Open an app to inspect its proposed changes, edit `.nero` and raw YAML source files, or browse saved history. Kustomize and Helm sources are managed in their own files and directories outside the dashboard. Saving an editable source writes it to the recorded file and invalidates the old plan. Run **Re-plan** to review a fresh diff before applying. Rollback previews show the cluster changes before the existing confirmation flow can proceed. Leaving the editor with unsaved text asks before discarding it.
Use **Remove app** from an app’s detail page to delete its Omen state and saved history. The confirmation card names the app, context, and source. Removing an app does not delete the source config file or resources already running in Kubernetes.

### Start it

Build Omen and make sure the target Kubernetes context is available to `kubectl`. Then, from the repository root:

```sh
cd dashboard
npm install
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The development command starts the API and Vite UI together. The API defaults to port `4179`; Vite proxies `/api` requests to it.

For a shared machine, set `OMEN_DASHBOARD_PASSWORD` to a strong, unique password before starting the dashboard. The dashboard will require sign-in; sessions use an HttpOnly, same-site cookie and expire after 12 hours of inactivity. Five failed attempts from one client are rate limited for 15 minutes. Keep the dashboard bound to loopback; this password gate protects other local users and processes that can reach the dashboard.

### Dashboard settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `OMEN_HOME` | `~/.omen` | State directory scanned for apps |
| `OMEN_BIN` | `omen` | Omen executable used for plans and actions |
| `OMEN_DASHBOARD_PORT` | `4179` | Local API port; Vite uses the same value for its proxy |
| `OMEN_DASHBOARD_PASSWORD` | unset | Enables password sign-in when set |

For a non-default executable, set `OMEN_BIN` before starting the dev command. For example:

```sh
OMEN_BIN="$PWD/../omen" npm run dev
```

The API and Vite bind to loopback. The API rejects requests with non-loopback Host or Origin values. It reads Omen state directories and supports adding a config without applying it. The app status shown in the dashboard comes from running `omen plan` for its selected Kubernetes context and environment.

Before an apply or rollback, the dashboard shows a plan and asks you to confirm the named context. The API runs the plan again immediately before it answers Omen’s confirmation prompt. If the result changed, it stops and returns the updated diff for review instead of sending `yes`. Only one action can run for the same app at a time.

### Build and tests

From `dashboard/`:

```sh
npm run build
npm test
```

The build type-checks the server and client before producing the Vite bundle. Dashboard tests cover state parsing, source-format detection, safe context/name validation, plan status mapping, navigation and keyboard tab switching, config saves, and API failure messaging.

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
- If a config source is renamed, pass the previous state name with `--name` to keep using that app’s history.
- The dashboard binds only to loopback. Without `OMEN_DASHBOARD_PASSWORD`, it has no user authentication and should be used only on a trusted single-user machine. Set the password for a shared machine.

## End-to-end CLI check

With the required tools and a configured cluster, run:

```sh
make
tests/e2e.sh
```
