# Anvil Next deployment staging

The rewrite runs in `anvil-next`. The incumbent runs in `anvil`.
`apps/anvil-next` currently serves the transitional deployment in `dotfiles`;
this staged overlay prepares the rewrite's own namespace, shared Nix store,
and database PVC. Render it without a cluster:

```sh
kubectl kustomize addrspace/staging/anvil-next
```

The base and both image digests come from Anvil revision `f36fd553fc5e271de8de332dbe9b948cc3fb2675` ([candidate build](https://github.com/blogle/anvil/actions/runs/46357258972)). The `anvild-master-key` SealedSecret is scoped to `anvil-next`; preserve it with the database across rollouts.

After activating the canary, onboard the GitHub App and model credentials over an authorized port-forward. Confirm how the private operator API will be isolated from sandbox workloads and unrelated cluster workloads before onboarding credentials or submitting commissions.
Existing SealedSecrets for `dotfiles` cannot be reused under a new namespace.

Run a bounded commission through the private Service to verify the cluster's
Agent Sandbox controller, shared Nix store and socket, signal path, and
workspace lifecycle. Move the public route and retire the transitional
workloads only after the canary passes. Flux has pruning disabled for the apps
layer, so removing the old overlay from that layer does not delete its objects.
