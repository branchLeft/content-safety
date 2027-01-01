# content-safety

The safety service for PublicPress, branchLeft's platform for independent journalism. It takes the PDQ hash of an uploaded picture, asks Arachnid Shield whether it matches known abuse material, and answers with whether the picture may be published. It carries no Ghost-specific assumptions.

[The safety service](docs/service.md) covers its configuration and verdicts.

## Run and test

Installing needs a GitHub token with `read:packages` in your user-level `~/.npmrc`, because the `@branchleft` packages come from GitHub Packages. Use the Node version in `.nvmrc` and npm.

```sh
npm ci
npm run typecheck
npm run build
npm run coverage
SAFETY_SERVICE_CONFIG=CONFIG_FILE_PATH npm start
```

The install, type check, build and tests are the commands CI runs; the tests use local stubs and no live service. The tools in `eval/` need only Python: `cd eval && python3 -m unittest discover -s tests -t .`

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report a security problem privately, as the [security policy](https://github.com/branchLeft/.github/blob/main/SECURITY.md) describes; do not open a public issue.

Source-available under the [PolyForm Shield License 1.0.0](LICENSE).
