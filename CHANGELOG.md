# Changelog

All notable changes to this project are listed here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

A release takes its notes from the heading `## [x.y.z]` for that version.

## [Unreleased]

### Added

- A release manifest, `upgrade.json`, read strictly by the control plane. An automatic update is allowed only when that manifest needs nothing from a person, and an update from a factory older than the manifest supports is refused. See [Updating the factory](docs/updating.md).

### Changed

- Running steps and runs show live elapsed time, including Running now on the Floor and the issue working box.

## [0.1.0] - 2026-11-25

First public release of Jaiph Factory.

### Added

- A control plane that takes issues, runs scheduled audits, has agents plan, build and review patches, and waits at human gates.
- `jaiph-factory demo`, `init` and `start`.
- A web UI on loopback, guarded by a token `init` stores outside the repository (`FACTORY_TOKEN=off` is the opt-out).
- Docker isolation for agents (repository read-only); host isolation when Docker is not running.
- A watchdog that detects stuck runs and repairs what it can without an agent.
- Last-good workflows when a worker cannot load the current ones, so a broken flow change does not stop the factory.
- Drift detection and Pull and restart for the factory's own code.
- Landing refuses a workflow change that would not load under the worker grants.

### Experimental

- Multi-factory features (parent and child factories, delegation).
- SSH workers (not offered; isolation is docker or host).
