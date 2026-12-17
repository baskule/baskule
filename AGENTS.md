# Working in the Baskule repository

Baskule runs the application in `app/` on a hosted runtime. See the [build guide](docs/building.md) for setup, [development workflow](docs/development-workflow.md) for local stacks, and [app guidance](app/AGENTS.md) for client and server conventions. [Contributing](CONTRIBUTING.md) covers collaboration.

## Compatibility and architecture

- Client/server compatibility follows `app/packages/contracts/release-compatibility.json`. Keep code needed within that window and remove it when support ends. Do not add dead flags or test substitutes for retired layouts.
- Released installations hold real user data. Schema and data-layout changes need forward migrations. Changes without a migration require maintainer approval and documented deployment steps, including affected data. Installation operators must authorize changes to their installations.
- Keep the fewest moving parts. Propose new cells, Durable Object classes, bindings, services, processes, or abstractions in an issue before implementing them; architecture changes need maintainer agreement.
- Keep one shared SQL client and one multiplexed alarm per SpaceCell. Workerd shares a Worker isolate across objects, so bind space-owned state to its object or server instance. See [the embedded runtime README](platform/src/agent/README.md).
- Keep maintained explanations and reproducible contributor guidance in `docs/`. Put temporary experiments, logs, and verification evidence under ignored `.run/`. Do not add probe routes or flags to runtime code.
- READMEs describe the current design. Keep private host details, credentials, logs, and user data outside tracked documentation.

## Focus verification on the change

For local development, `scripts/worktree setup` prepares a worktree and `source scripts/env.sh` loads its environment. Build SpaceCell with `scripts/worktree runtime` only when the local app or a check imports the runtime. Rerun it after changing `app/`.

Use `scripts/check plan` to select the smallest check that proves the change. During iteration, use focused unit checks and the affected component or feature journey. Run wider verification only when the change or an unresolved risk justifies it. Reuse passing evidence while its inputs remain unchanged.

Use the fake LLM by default. Real-model checks (`@real`) can call paid providers. Run real-model checks and performance samples (`@perf`) only when explicitly requested. Deployed-stack checks, deployments, restarts, and data wipes require authorization from the installation's operator. Live checks exercise the deployed build and can change its provider routing.

Diagnose failures against the product, harness and environment. Wait on observable conditions with timeouts. Never stop another run to free a port. Clean up stacks you started and preserve evidence under `.run/evidence/`. Inspect CI logs before retrying failed jobs.

For end-to-end checks, see [web verification](.agents/skills/verify-baskule/SKILL.md) and [mobile verification](.agents/skills/verify-baskule-mobile/SKILL.md).

## Changes and review

Work on one branch per change from `main` of `baskule/baskule`, in a fork or, with write access, in the repository. Open the pull request against `main`. Fill in the [pull request template](.github/pull_request_template.md). Follow the [review guidance](docs/review-loop.md) and keep follow-up suggestions separate from the change's scope.

Preserve upstream licenses, attribution, and third-party notices. Do not publish credentials, signing material, private environment files, raw session payloads, or assistant state.
