# Third-party notices

Jaiph Factory is licensed under the Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)). It bundles the following work under other licences. Nothing else is vendored: the factory has no npm dependencies.

| Path | What | Licence | Licence file |
| --- | --- | --- | --- |
| `web/vendor/mermaid.min.js` | [Mermaid](https://github.com/mermaid-js/mermaid) 11.17.2, fetched by `bin/vendor-mermaid` from the npm package `mermaid@11.17.2`, checked against a pinned SHA-256 | MIT, Copyright (c) 2014 - 2022 Knut Sveidqvist | `web/vendor/mermaid.LICENSE` (copied by the same script) |
| `skills/security-audit/` | [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill), commit `c1c8a8c1471069fb0e188eeaff69b8e8db6564a8`; the attribution is at the top of its `SKILL.md` | MIT, Copyright (c) 2025-2026 Cloudflare, Inc. | `skills/security-audit/LICENSE` |

`.jaiph/factory/skills/` holds copies of the skills in `skills/`, with the same licence files.

## Bundled skills

Each directory under `skills/` has either a `LICENSE` file (vendored) or an `OWN-WORK` marker (written for this repository, Apache License 2.0). `test/licensing.test.mjs` fails if one has neither, or if a vendored file is missing from NOTICE or this page.

| Skill | Status |
| --- | --- |
| `security-audit` | Vendored, MIT, see above |
| `diataxis` | Own work |
| `docs-parity` | Own work |
| `parent-factory` | Own work |
| `ui-density` | Own work. `EVIDENCE.md` cites published research; it quotes none of it |
