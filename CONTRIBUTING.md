# Contributing

Thanks for your interest in improving `opencode-auto-fallback`.

## Reporting issues

Open a GitHub issue with:

- Your OpenCode version (`opencode --version`).
- The provider(s) and model(s) involved.
- What you expected and what happened.
- Output of `/fallback status` with any keys or tokens redacted.

Do not paste API keys, OAuth tokens, or private session transcripts into issues.

## Development

The project uses [Bun](https://bun.sh) for install, tests, and type checking.

```sh
bun install
bun run typecheck
bun test
```

Tests run entirely against mocked providers in `test/harness.ts`; they never
contact a real provider or spend quota.

## Pull requests

- Keep changes focused and consistent with the existing style.
- Add or update tests for behavior changes.
- Make sure `bun run typecheck` and `bun test` pass before opening a PR.
- Describe the user impact and any tradeoffs in the PR body.

## License

By contributing you agree that your contributions are licensed under the
project's [MIT License](LICENSE).