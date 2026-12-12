## Summary

<!-- Briefly describe what changed and why. -->

## Type of Change

- [ ] Bug fix (`fix`)
- [ ] Feature (`feat`)
- [ ] Security hardening (`security`)
- [ ] Documentation / Chore (`docs`, `chore`)

## Verification Checklist

- [ ] `npm test` passes locally (**401+ tests** across 34 files, exit code `0`)
- [ ] `npm run build:dashboard` succeeds cleanly (`vite build`)
- [ ] `npm audit --omit=dev --audit-level=high` reports **0** high/critical production vulnerabilities
- [ ] Zero hardcoded secrets, API keys, or `.env` files staged (Secret-Pattern Audit Check passes)
- [ ] Security invariants preserved (raw-body HMAC verification, DNS-pinned SSRF checks, NoSQL/ReDoS sanitization, prototype/depth guards, zero-payload logging/UI redaction)
- [ ] Documentation updated (`README.md`, `CONTRIBUTING.md`, `docs/`) if routes, env vars, or adapters changed

## Additional Notes

<!-- Optional context for reviewers, linked issues, or exit/chaos test output if Docker tests were run. -->
