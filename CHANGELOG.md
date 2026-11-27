# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-11-28

Initial public release.

### Added

- Automatic fallback that switches the active session to a verified free model
  when the current model hits a quota, rate limit, auth failure, model-unavailable,
  or provider outage.
- Model discovery across connected providers with conservative free-status
  verification (OpenRouter live catalog, explicit `free` catalog entries, and
  opt-in trusted providers).
- Background zero-cost availability probes that promote unverified free models
  without touching the session.
- Candidate scoring across health, capability, context window, speed, and user
  preference.
- Per-model and per-provider cooldowns with persisted failure history.
- `/fallback` command with `on`, `off`, `status`, `refresh`, `probe`, and `reset`.
- Configuration via plugin options with safe defaults; paid fallback is opt-in.