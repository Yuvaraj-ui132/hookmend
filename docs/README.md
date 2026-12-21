# Hookmend Documentation Index

This directory contains technical specifications, architecture decisions, and experimental benchmark results for Hookmend.

## Core Documents

- [Specification (SPEC.md)](SPEC.md): Full technical specification (v0.4.0), covering system architecture, schemas, API contracts, adapter interfaces, and decision log (D1–D57).
- [Configuration Reference (CONFIG.md)](CONFIG.md): Complete list of environment variables, defaults, and operational tuning knobs.
- [Chaos Test Suite (CHAOS.md)](CHAOS.md): Fault injection scenarios, test matrix, observed recovery times, and reproduction instructions for scenarios C1 through C7.
- [Integration Guide (INTEGRATION.md)](INTEGRATION.md): Pushing events, managing sources, outgoing delivery, SSRF rules, and Compose setup.
- [Per-Source Outgoing Secrets (OUTGOING-SECRETS.md)](OUTGOING-SECRETS.md): Optional AES-256-GCM encrypted per-source signing secrets, rotation, and limits.
- [Performance Benchmarks (PERF.md)](PERF.md): Local load test results, pipeline drain times, RPS step benchmarks, and single-host measurement parameters.
