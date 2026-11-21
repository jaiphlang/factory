# Connectors and other ways in

**Summary.** Issues reach the factory from the UI, the HTTP API, a drop folder, scheduled audits, and connectors that poll a tracker. This page is the owner of how each source works and how the GitHub connector treats untrusted authors.

## Connectors

A connector polls a tracker and files matching issues for triage. GitHub is built in:

```json
"connectors": [
  { "id": "issues", "type": "github", "project": "owner/repo", "label": "factory",
    "cron": "*/10 * * * *", "trusted_authors": ["you"], "write_back": true }
]
```

- **What is imported:** open issues carrying `label` (default `factory`; `""` imports every open issue). Pull requests are skipped. Each issue is filed once. `project` defaults to the GitHub repository your checkout's `origin` points at.
- **Trust:** an issue is text written by someone else. Every imported issue goes to triage, but one opened by a login outside `trusted_authors` is marked untrusted and its patch never merges without you. Issues opened by a login in `trusted_authors` may auto-merge like your own issues.
- **Status back:** when the issue lands, is rejected, or is reverted, the factory comments on the issue (turn off with `"write_back": false`).
- **Credentials:** `GITHUB_TOKEN` from the environment, or the token of a logged-in `gh`. Connectors run in the host worker; the token never enters the agent container. `FACTORY_GITHUB_API` points at GitHub Enterprise.
- **Schedules page:** shows each connector's last import and an **Import now** button.

A connector is two scripts in `.jaiph/factory/flows/connectors.jh` returning one shape, so GitLab, Linear or Jira are added there without touching the engine.

## Every way in

- **UI:** Issues, New issue: a message box, **Send**, **Cancel** and a **Create another** box (checked by default: after a send the form is cleared and links to the new issue; unchecked, the new issue opens). Triage sets the title.
- **Trackers:** a connector (above).
- **HTTP:** `curl -X POST localhost:7433/api/issues -H 'content-type: application/json' -H "authorization: Bearer $FACTORY_TOKEN" -d '{"title":"…","body":"…"}'`. Either `title` or `body` is enough; without a title the first line of the body is used until triage plans one. With neither the answer is 400 `a message is required`.
- **Files:** drop a `.md` or `.txt` file into the drop folder shown on the Settings page. The first line is the title.
- **Audits:** on their schedule, or **Run now**.
