# Tradeoffs and limitations

These are real constraints of the current implementation, verified against the
source and the test suite. They are documented here so expectations are accurate.

## Switching mechanism

Provider switching relies on the `retry` hook plus `session.switchModel`.
`experimental.model.resolve` cannot switch providers, so it is not used for the
switch itself. This was verified against OpenCode 2.3.2 with mocked providers.

## Attempt limits still apply

OpenCode's built-in maximum attempt count is not extended by fallback. If the
built-in limit is reached before a free candidate is found, the request stops.

## Probes confirm availability, not price

A zero-cost probe confirms that a model responds. It does not prove the provider
is free. Only catalog entries with zero cost are probed, and a promoted model's
status expires after `probeTTLms`, after which it must be re-probed.

## Free status is conservative

A genuinely free model may be skipped when its provider does not expose verifiable
pricing or plan data. This is intentional: the plugin prefers missing a free model
over accidentally using a paid one. Widen the set deliberately with
`trustFreeTierProviders` or `allowPaidFallback`.

## Notices are best effort

In-session notices are a convenience. `/fallback status` is the reliable source of
state.