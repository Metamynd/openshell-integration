# MetaMynd × OpenShell integration

[![HOL Guard](https://img.shields.io/endpoint?url=https%3A%2F%2Fhol.org%2Fapi%2Fregistry%2Fbadges%2Fplugin%3Fslug%3Dmetamynd%252Fopenshell-integration%26metric%3Drelease)](https://hol.org/registry/plugins/metamynd%2Fopenshell-integration?utm_source=hol_marketplace&utm_medium=plugins_badge&utm_campaign=plugins&utm_content=metamynd%2Fopenshell-integration&ref=plugin-author-27aa10b0)

A proof of concept that puts MetaMynd's agent-authorization decisions behind [OpenShell](https://github.com/ai-openshell/openshell) (CNCF) supervisor middleware. OpenShell supplies containment, egress control and credential isolation. MetaMynd supplies business authority: live mandates, spend and merchant rules, human escalation, behavioural anomaly checks, per-agent identity, and an anchored evidence trail.

This is a POC built on public, released extension points. It is not a claim of partnership, endorsement or a completed product integration.

**Start with the [integration report](docs/report/integration-report.md).**

## Status

The POC is complete through M5 on one host (recorded on OpenShell `v0.1.2`, now pinned to `v0.1.11`, and every milestone rerun live on `v0.1.10` on 3 Dec 2026; metamynd.ai `v1.71.0`, latency re-measured on `v1.72.0`, WSL2). A governed purchase from an OpenShell sandbox:
1. is authorized at metamynd.ai as the agent bound to that sandbox;
2. has its credential substituted by OpenShell;
3. is re-verified and settled by MetaMynd's purchasing gateway;
4. executes exactly once.

A 22-row adversarial matrix, including a second client and a check that no agent key is reachable from a sandbox, passed with the purchasing gateway enforcing and in verify-only mode. Every decision joins across OpenShell OCSF, the adapter journal, MetaMynd evidence and the ledger. The independent threat review is still open.

## Contents

| Path | What |
| --- | --- |
| [`docs/report/integration-report.md`](docs/report/integration-report.md) | Results, findings, limitations and next steps |
| [`docs/report/upstream/`](docs/report/upstream) | Seven OpenShell issue drafts (one reproducible bug), not filed |
| [`docs/runbook.md`](docs/runbook.md) | How to run every milestone, and the raw result of every run |
| [`docs/design.md`](docs/design.md), [`docs/build-plan.md`](docs/build-plan.md) | Adapter design and milestones M0–M5 |
| [`MetaMynd_OpenShell_Integration_POC_Scope_v0.3.md`](MetaMynd_OpenShell_Integration_POC_Scope_v0.3.md) | The POC scope |
| [`packages/adapter/`](packages/adapter) | The MetaMynd OpenShell adapter (gRPC middleware), binding registry, revocation watcher |
| [`packages/purchasing-gateway/`](packages/purchasing-gateway) | MetaMynd's `agentsafe-http-gateway` over TLS in front of the purchasing API |
| [`packages/mock-purchasing/`](packages/mock-purchasing) | Idempotent mock purchasing API and ledger |
| [`packages/poc-cli/`](packages/poc-cli) | Enrolment, native baseline, evidence joiner, latency client |
| [`tools/`](tools) | Host preflight and one script per milestone (`m0-*` … `m5-*`, `m4-matrix.sh`, `poc-stack.sh`, `policy-lint.sh`) |
| [`proto/v0.1.11/`](proto/v0.1.11), [`versions.lock`](versions.lock) | Vendored OpenShell middleware protos (Apache-2.0) and every version pin |

## Getting started

```sh
bash tools/host-preflight.sh   # on the WSL2 or Linux host that runs OpenShell
npm ci
npm run check                  # lint, tsc --checkJs, node:test
```

Then follow [`docs/runbook.md`](docs/runbook.md). It needs a MetaMynd tenant (`.env.poc`, gitignored) and an OpenShell `v0.1.11` gateway.

## Versions

| Plugin | OpenShell | Middleware API | Supervisor trust for the POC CA |
| --- | --- | --- | --- |
| `0.3.0` | `v0.1.11` (`2b03ec2d`) | as `0.2.1`; adds the `integrate-metamynd-openshell` skill | as `0.2.1` |
| `0.2.1` (not released separately) | `v0.1.11` (`2b03ec2d`) | `HttpHooks`, protos unchanged from `v0.1.10` | `[openshell.supervisor.network] additional_ca_bundle` |
| `0.2.0` | `v0.1.10` (`152c59d3`) | `HttpHooks` (`openshell.supervisor-middleware.http-hooks`) | `[openshell.supervisor.network] additional_ca_bundle` |
| `0.1.0` | `v0.1.2` (`6648bd0c`) | legacy `EvaluateHttpRequest` + `HttpResponsePreReturn` | derived image `local/openshell-supervisor:0.1.2-pca` |

## Add MetaMynd to your own OpenShell sandbox

The [`integrate-metamynd-openshell`](skills/integrate-metamynd-openshell/SKILL.md) skill walks your coding agent through governing a real API from your own sandbox:
1. Enrol the agent with its mandate (`tools/enrol-agent.sh`).
2. Put the API behind MetaMynd's gateway (`tools/enrol-gateway.sh`, `STACK_UPSTREAM=… tools/poc-stack.sh up`).
3. Register the adapter as the last fail-closed middleware.
4. Bind the sandbox to the agent.
5. Prove allow, deny and no bypass.

It asks before touching `gateway.toml` or restarting the OpenShell gateway, and never handles your secrets. The governed request must be JSON over HTTPS with top-level `amount`, `currency` and `merchant` fields.

## Install as an AI coding plugin

The plugin has two skills: `integrate-metamynd-openshell` (above) and `run-openshell-poc`, which reproduces the proof of concept with testnet agents and a mock purchasing API. It installs instructions only: no MCP server, hooks or background process.

Claude Code:

```text
/plugin marketplace add Metamynd/openshell-integration
/plugin install metamynd-openshell-poc@metamynd-openshell
```

Then ask: *"Add MetaMynd authorization to my OpenShell sandbox"*. Codex loads the same skills through `.codex-plugin/plugin.json`.

OpenShell is a CNCF project, licensed under Apache-2.0 (copyright NVIDIA Corporation and affiliates). OpenShell, CNCF and NVIDIA are trademarks of their respective owners.
