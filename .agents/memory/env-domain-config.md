---
name: Canonical domain configuration
description: Domain safety requirements and limits of the earlier production diagnosis.
---

Use smart-scheduler.ai for platform links and noreply@smart-scheduler.ai for platform email. Reject deprecated mysmartscheduler.co values in domain resolution.

**Why:** Previously sent invitations used the deprecated domain. Historical configuration included stale defaults. The earlier claim that dotenv overrides existing secrets was incorrect: without override enabled, existing environment values win. The exact production configuration source was not conclusively established.

**How to apply:** Use centralized domain resolution rather than raw environment values. Do not read or edit credential files to diagnose configuration. Check production configuration through supported environment tools and verify new emails separately from startup configuration.

An environment value present before dotenv runs proves a runtime input, not which Replit secret store supplied it. Secret-existence metadata cannot verify values or attribute shared-versus-production precedence.

**Why:** Repeated credential-update and republish instructions did not resolve a production-only OAuth client mismatch despite the workspace matching the intended client. Treating presence checks as proof of user misconfiguration led to an unproductive loop.

**How to apply:** Use value-free source and expected-value diagnostics to establish the boundary. If the user has already confirmed production settings and republished, investigate platform configuration delivery rather than repeatedly asking for the same changes; clearly state when platform-side inspection is unavailable.