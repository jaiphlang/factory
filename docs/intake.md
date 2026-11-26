# Ways in

**Summary.** Issues reach the factory from the UI, the HTTP API, a drop folder, scheduled audits, and import schedules that poll a tracker. The UI, the API and the drop folder also take a ready-made patch. This page is the owner of how each source works and how a submitted patch is read and gated. How a tracker import works and treats untrusted authors is in [import schedules](schedules.md#import-schedules), which replaced the connectors of older factories.

## Every way in

- **UI:** Issues, New issue: a message box, **Send**, **Cancel**, **Attach patch** and a **Create another** box (checked by default: after a send the form is cleared and a toast links the new issue's id, then shows the title from that create; unchecked, the new issue opens with **Sent**). Triage may retitle it later. With a `.patch` or `.diff` file attached the message is optional and goes along as a note.
- **Trackers:** an [import schedule](schedules.md#import-schedules), such as the suggested GitHub import.
- **HTTP:** (all routes: [HTTP API](api.md#issues)) `curl -X POST localhost:7433/api/issues -H 'content-type: application/json' -H "authorization: Bearer $FACTORY_TOKEN" -d '{"title":"…","body":"…"}'`. Either `title` or `body` is enough; without a title the first line of the body is used until triage plans one. With neither the answer is 400 `a message is required`. Optional `suggested_risk` is an integer 1-10; omit it or send `null` when unset. Any other value is 400 `suggested_risk must be an integer from 1 to 10`. Triage reads it as a hint; see [the pipeline](pipeline.md#priority).
- **Files:** drop a `.md` or `.txt` file into the drop folder shown on the Settings page. The first line is the title. A `.patch` or `.diff` file is a submitted patch.
- **Patches over HTTP:** send `patch` (the file's text) and optionally `name` (its file name) and `body` (a note) to `POST /api/issues`. A request body may be 15 MB. The token rule is the one for every write: with a token configured the call needs it, without one it does not. A file that cannot be read as a patch is answered 400 with the reason.
- **Audits:** on their schedule, or **Run now**.

## Submitted patches

A finished patch (`git format-patch` output, a plain `git diff`, or another tool's) becomes one issue of type `patch` in `queued`. Its patch is stored as the issue's patch, so the patch view shows it before any build.

- **Reading it.** The first mail's subject and message are the title and body; triage may retitle it. A file of several mails becomes one issue: the mails are put in `[PATCH n/m]` order (file order when they are not all numbered), applied one after the other, and squashed into one mail with the first mail's author ([who the commit names](pipeline.md#submitted-patches)). The file is refused when one does not apply on the ones before it. A plain diff is titled by its file name.
- **Base.** The `base-commit:` trailer (`git format-patch --base`) when that commit is in the clone's history, else the clone's head.
- **Refused at once.** Each mail is read with the strict parse every built patch gets (`inspectPatch`): text git would not write, such as a second mail smuggled into a signature, refuses the file, as do a mail that changes no file and a file over the 64 MB patch limit. The API answers 400; a dropped file becomes an issue waiting for you with the reason.
- **Gated before triage.** The stored patch passes the same rules as a built one: nothing under `.jaiph/`, well formed, within the size limit. One that fails goes to Needs attention with the reason and never reaches an agent; **Retry** runs the gates again.
- **Triage** reads the patch, not a description of it: the patch (commit message and diff) clipped to 40,000 characters, and a `<submitted_patch>` section in its context with the diffstat and the path of the whole file, which it must read when the patch is clipped. It sets the title, summary, kind, priority, risk, tier, effort and `after`, writes the plan as what the patch does and why, and may ask or decline. It never splits a patch or folds it into another issue; the factory keeps only the first task it gives.
- **No build.** A planned patch issue skips the build and is reviewed, merged and landed with its author: see [the patch path](pipeline.md#submitted-patches). Approval, review and auto-merge rules are those of any issue; a patch from an untrusted source is marked untrusted and never merges without you.
