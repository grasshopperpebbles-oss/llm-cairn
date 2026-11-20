# Contributing

Issues and pull requests are welcome.

## Setup

You need Node 22 and pnpm 9.12.0.

```sh
pnpm install
pnpm build
pnpm test
```

`pnpm build` builds every package in order (the core package and the providers depend on each other, so the build runs one package at a time).

## Pull requests

- Keep a change to one concern. Add or update tests with it.
- Run `pnpm test` and `pnpm build` before you open the PR.
- Run `sh scripts/leak-check.sh` if you touch docs or config; it must exit 0. Maintainers can add private patterns with `LEAK_CHECK_EXTRA=<file>` (one regex per line).
- Changes to the `/v1` request or response shape need a note in `CHANGELOG.md`. Breaking changes belong in `/v2`.

## Security problems

Do not file those as issues. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under Apache-2.0.
