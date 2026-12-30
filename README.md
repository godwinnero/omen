# omen
## Example: catching drift
Someone scales production by hand, and `omen apply` notices:

```
$ kubectl --context kind-omen scale deploy/web-prod --replicas=2
$ ./omen apply examples/k8s.nero
-  replicas: 2
+  replicas: 5
apply these changes? (yes/no) no
cancelled
```
(output trimmed)

## Config
One definition produces every environment. From `examples/k8s.nero`:

```
return if env == "prod" { 5 } else if env == "staging" { 2 } else { 1 }

for env in ["dev", "staging", "prod"] {
```

## How it works
1. `nero` turns the config into Kubernetes YAML.
2. `kubectl diff` compares it with the live cluster.
3. Omen compares it with the last applied YAML to find removed resources.
4. After you confirm, it applies, waits for rollouts, deletes and saves state.
