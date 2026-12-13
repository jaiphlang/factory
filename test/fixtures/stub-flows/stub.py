#!/usr/bin/env python3
"""The stub workflow set's one script: each def of factory.jh calls it with its
name and arguments (each prefixed "a:", because jaiph drops empty arguments).
It answers at once from the inputs alone: no model, no prompt, no check
command, no nested jaiph test, no network. Markers in an issue's title, body or
change requests choose another outcome; README.md lists them.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import time

WS = os.environ.get("JAIPH_WORKSPACE") or os.getcwd()
OUT = os.environ.get("JAIPH_ARTIFACTS_DIR", "")
SCRATCH = os.environ.get("FACTORY_SCRATCH", "")
IDENTITY = {"GIT_AUTHOR_NAME": "Jaiph Factory", "GIT_AUTHOR_EMAIL": "no-reply@jaiph.org",
            "GIT_COMMITTER_NAME": "Jaiph Factory", "GIT_COMMITTER_EMAIL": "no-reply@jaiph.org"}


def git(cwd, *argv, check=True, stdin=None):
    done = subprocess.run(["git", *argv], cwd=cwd, capture_output=True, text=True, input=stdin,
                          env={**os.environ, **IDENTITY, "GIT_EDITOR": "true"})
    if check and done.returncode != 0:
        sys.exit(f"git {argv[0]} failed: {(done.stderr or done.stdout).strip()}")
    return done.stdout.strip() if check else done


def say(**answer):
    print(json.dumps(answer))


def write(path, text, mode="w"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode, encoding="utf-8") as handle:
        handle.write(text)


def read(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except OSError:
        return ""


def scratch(name):
    dir = os.path.join(SCRATCH, name)
    subprocess.run(["rm", "-rf", dir], check=True)
    os.makedirs(SCRATCH, exist_ok=True)
    git(WS, "clone", "--quiet", "--shared", WS, dir)
    git(dir, "config", "commit.gpgsign", "false")
    return dir


def drop(name):
    subprocess.run(["rm", "-rf", os.path.join(SCRATCH, name)], check=True)


def run_id():
    """This run's id, from the RUN_START line of its journal (a script is not given JAIPH_RUN_ID)."""
    for line in read(os.path.join(os.path.dirname(OUT), "run_summary.jsonl")).splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "RUN_START":
            return str(event.get("run_id", ""))
    return ""


def wait_while(seconds, release=None):
    """Holds, ending early when the run is gone (this process's parent changed) or `release` appears."""
    parent, end = os.getppid(), time.monotonic() + seconds
    while time.monotonic() < end and not (release and os.path.exists(release)):
        if os.getppid() != parent:
            sys.exit(1)
        time.sleep(0.05)


# ---- the patch a build leaves ---------------------------------------------------

FORM = ["-c", "format.signature=", "-c", "format.signatureFile=", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false",
        "format-patch", "--quiet", "--no-signature", "--no-notes", "--no-cover-letter", "--no-attach", "--no-add-header", "--no-base",
        "--src-prefix=a/", "--dst-prefix=b/", "--stdout"]


def leave_patch(dir, base, subject, id):
    git(dir, "add", "-A")
    git(dir, "reset", "--quiet", "--soft", base)
    if git(dir, "diff", "--cached", "--quiet", check=False).returncode == 0:
        sys.exit("the agent finished without changing anything, so there is no patch to review")
    git(dir, "commit", "--quiet", "--no-verify", "-m", subject, "-m", f"Built by jaiph-factory task {id}.")
    write(os.path.join(OUT, "changes.patch"), subprocess.run(["git", *FORM, f"{base}..HEAD"], cwd=dir, capture_output=True, text=True, check=True).stdout)
    stat = git(dir, "diff", "--shortstat", base, "HEAD")
    num = lambda word: (re.search(rf"(\d+) {word}", stat) or [0, "0"])[1]
    return {"base_sha": base, "files": str(len(git(dir, "diff", "--name-only", base, "HEAD").splitlines())),
            "insertions": num("insertion"), "deletions": num("deletion")}


def level(text, name):
    found = re.search(rf"DEMO_{name}_(\d+)", text)
    return int(found.group(1)) if found else None


def scores(title, plan):
    if "DEMO_BAD_SCORE" in title:
        return {"confidence_score": 11, "confidence_reason": "none", "confidence_note": "", "assumptions": []}
    if "DEMO_GUESS" in title and "The requester answered" not in plan:
        return {"confidence_score": 4, "confidence_reason": "requirements", "confidence_note": "The plan does not say where the line goes.",
                "assumptions": [{"text": "The line goes at the end of FACTORY_DEMO.md."}, {"text": "Plain text, no Markdown."}]}
    asked = level(title, "CONFIDENCE")
    return {"confidence_score": asked or 9, "confidence_reason": "implementation" if asked else "none",
            "confidence_note": "Demo: the builder asked for a low score." if asked else "Demo: a one-line change the check command covers.", "assumptions": []}


def required(text):
    return re.findall(r"DEMO_REQUIRE:(\w+)", text)


# ---- build and rewire -----------------------------------------------------------

def own_file(text):
    found = re.search(r"DEMO_FILE_(\d+)", text)
    return f"DEMO_{found.group(1)}.md" if found else None


def append(dir, name, line):
    write(os.path.join(dir, name), f"- {line}\n", "a")


def keep_requests(dir, feedback, name, forget):
    newest = re.split(r"^\s*\d+\. Requested ", feedback, flags=re.M)[-1]
    words = required(newest) if forget else required(feedback)
    lines = read(os.path.join(dir, name)).splitlines(keepends=True)
    kept = [line for line in lines if not line.startswith("- requested ") or line.split()[-1] in words]
    kept += [f"- requested {word}\n" for word in words if f"- requested {word}\n" not in kept]
    write(os.path.join(dir, name), "".join(kept))


def offered_skills(stage):
    """The skills assigned to `stage` in skills.json that have a SKILL.md, as the real skills index offers them."""
    root = os.path.join(WS, ".jaiph", "factory")
    try:
        assigned = json.loads(read(os.path.join(root, "skills.json"))).get("stages", {})
    except ValueError:
        assigned = {}
    return [name for name in sorted(assigned) if stage in (assigned.get(name) or []) and os.path.exists(os.path.join(root, "skills", name, "SKILL.md"))]


def related_repositories():
    """The names in the related-repositories note the factory hands over beside the clone."""
    text = read(os.path.join(WS, "..", "handoff", "context.md"))
    return re.findall(r"^- ([a-z0-9_-]+): (\S+), from ", text, re.M)


def apply_prior(dir, prior):
    if prior and os.path.exists(prior):
        git(dir, "apply", "--index", "--whitespace=nowarn", prior)


def repair(dir):
    """The repository's check rule, as the tests set it: NEEDS_REPAIR needs the repair line."""
    text = read(os.path.join(dir, "FACTORY_DEMO.md"))
    if "NEEDS_REPAIR" in text and "check repaired" not in text:
        append(dir, "FACTORY_DEMO.md", "check repaired")
        return True
    return False


def built(dir, base, subject, id, title, plan, repaired=False):
    stats = leave_patch(dir, base, subject, id)
    drop(f"build-{id}")
    answer = scores(title, plan)
    if repaired:  # a repair answers its scores again
        answer["confidence_note"] = "Demo: repaired what the check command reported."
    say(status="built", reason="", question="", **stats, check="passed", **answer, key_changes=[])


def build(id, title, plan, feedback, prior):
    text = f"{title}\n{plan}\n{feedback}"
    if "DEMO_BUILD_FAILED" in title:
        return say(status="failed", reason="The demo asked for a failed build.", question="", **scores(title, plan), key_changes=[])
    if "DEMO_BUILD_ASK" in title and "The requester answered" not in plan:
        return say(status="needs_info", reason="", question="Which file should the line go in?", **scores(title, plan), key_changes=[])
    if "DEMO_BAD_SCHEMA_TWICE" in title:  # what Jaiph reports when the answer misses a field twice
        sys.exit('prompt response missing required field "confidence_note"')
    dir = scratch(f"build-{id}")
    base = git(dir, "rev-parse", "HEAD")
    apply_prior(dir, prior)
    if "DEMO_HANG" in title:
        task = dir.rstrip("/")
        write(f"{task}.hang", run_id())
        wait_while(600, f"{task}.release")
        if os.path.exists(f"{task}.release"):
            os.remove(f"{task}.release")
    elif "DEMO_SLOW" in title:
        wait_while(20)
    name = own_file(text) or ("OTHER_DEMO.md" if "DEMO_OTHER_FILE" in text else "FACTORY_DEMO.md")
    append(dir, name, f"built: {title}")
    skills = offered_skills("build")
    if skills:
        append(dir, name, "skills offered: " + ", ".join(skills))
    related = related_repositories() if "DEMO_RELATED" in text else []
    if related:
        append(dir, name, "related repositories: " + ", ".join(found[0] for found in related))
    keep_requests(dir, feedback, own_file(text) or "FACTORY_DEMO.md", "DEMO_FORGET_EARLIER" in title)
    if "DEMO_UI_PANEL" in title:
        lines = ["Ready to ship", "Nothing to ship. Your checkout has everything that landed."]
        if "DEMO_UI_INTERNAL" in title:
            lines.append("The clone has factory code this process does not run.")
        code = "".join(f"  h(\"p\", {{}}, {json.dumps(line)}),\n" for line in lines)
        write(os.path.join(dir, "web", "views", "demo-panel.js"), f"export const panel = () => [\n{code}];\n")
    if "DEMO_LARGE" in title:
        write(os.path.join(dir, "vendor", "large.js"), "// vendored\n" + "x" * 2_200_000 + "\n")
    if "DEMO_TOUCH_JAIPH" in text:
        write(os.path.join(dir, ".jaiph", "factory", "flows", "note.md"), "agents were here\n")
    if "DEMO_SENSITIVE" in text:
        write(os.path.join(dir, "package.json"), "{}\n")
    built(dir, base, title, id, title, plan, repair(dir))


def rewire(id, instruction, feedback, prior):
    text = f"{instruction}\n{feedback}"
    dir = scratch(f"build-{id}")
    base = git(dir, "rev-parse", "HEAD")
    apply_prior(dir, prior)
    flows = os.path.join(dir, ".jaiph", "factory", "flows")
    entry = os.path.join(flows, "factory.jh")
    write(entry, "# Edited by the stub from a prompt.\n", "a")
    if "DEMO_FLOW_OUTSIDE" in text:
        write(os.path.join(dir, "README.md"), "edited by a flow edit\n", "a")
    if "DEMO_FLOW_BREAK" in text:
        write(entry, read(entry).replace("export def agent_ping(", "export def agent_pong("))
    if "DEMO_FLOW_UNGRANTED" in text:
        write(entry, re.sub(r"^(script report)\s*=", r"\1 use FACTORY_NOT_GRANTED =", read(entry), count=1, flags=re.M))
    stats = leave_patch(dir, base, instruction.strip().splitlines()[0][:70] if instruction.strip() else "Edit the workflows", id)
    drop(f"build-{id}")
    say(status="built", reason="", question="", **stats, check="passed", **scores(instruction, ""), key_changes=[])


# ---- triage ---------------------------------------------------------------------

def triage(id, title, body, context):
    item = f"{title}\n{body}"
    answered = "Human (answer)" in context
    if "DEMO_DECLINE" in item:
        return say(status="declined", reason="This is outside what this repository does.", question="", form="", tasks=[])
    if any(mark in item for mark in ("DEMO_ASK", "DEMO_FORM", "DEMO_BAD_FORM")) and not answered:
        form = ""
        if "DEMO_FORM" in item:
            form = json.dumps([
                {"id": "module", "label": "Which module?", "type": "radio", "options": ["server", "web"], "required": True},
                {"id": "checks", "label": "Which checks?", "type": "checkbox", "options": ["unit", "end to end"], "default": ["unit"]},
                {"id": "tier", "label": "Tier", "type": "select", "options": ["quick", "deep"], "default": "deep"},
                {"id": "notes", "label": "Anything else?", "type": "text"}])
        elif "DEMO_BAD_FORM" in item:
            form = json.dumps([{"id": "module", "label": "<b>Which</b>", "type": "slider", "options": []}])
        return say(status="needs_info", reason="The request does not say where the change belongs.", question="Which module should this change live in?", form=form, tasks=[])
    safety = 1 if "DEMO_LOW_SAFETY" in item else 9

    def task(name, **extra):
        plan = ("### Goal\nRecord the demo task in FACTORY_DEMO.md.\n\n### Changes\n- `FACTORY_DEMO.md`: append one line for this task.\n\n"
                "### Tests\n- The project's check command still passes.\n\n### Acceptance criteria\n- FACTORY_DEMO.md names this task.\n\n### Out of scope\n- Everything else.")
        if answered:
            plan += "\n\nThe requester answered the builder's questions."
        return {"title": name[:70], "kind": "chore", "safety": safety, "tier": "quick", "effort": "low", "priority": "", "summary": f"Stub plan for: {name}",
                "existing": "", "after": "", "child": "", "plan": plan,
                # A request from the Flows page is a workflow edit (rewire).
                "workflow": "Filed from the Flows page" in context, **extra}

    status, reason, tasks = "planned", "", [task(title)]
    named = re.search(r"DEMO_COMBINE:(I-\d+)", item)
    if "DEMO_SPLIT" in item:
        status, reason, tasks = "split", "Two independent parts; the second builds on the first.", [task(f"{title} (part 1)"), task(f"{title} (part 2)", after="1")]
    elif named:
        status, reason, tasks = "split", f"Belongs with {named.group(1)}, so it was folded in.", [task(f"the named issue and {title}", existing=named.group(1))]
    say(status=status, reason=reason, question="", form="", tasks=tasks)


# ---- review ---------------------------------------------------------------------

INTERNAL = re.compile(r"\b(clone|process|drift|tick|lane|def|sha)\b", re.I)


def panels_of(patch):
    shown_all, terms = [], []
    for chunk in re.split(r"^diff --git ", patch, flags=re.M)[1:]:
        path = chunk.split()[0][2:]
        if not path.startswith("web/"):
            continue
        shown = [t for line in chunk.splitlines() if line.startswith("+") and not line.startswith("+++")
                 for t in re.findall(r'"([^"]*[A-Za-z][^"]*)"\)', line)]
        shown_all.append(f"Panel text ({path}):\n" + "\n".join(shown))
        terms += [f'Internal term "{m}" in {path}: {t}' for t in shown for m in INTERNAL.findall(t)]
    return shown_all, terms


def review(id, title, plan, patch):
    text = read(patch)
    quality = level(title, "QUALITY")
    scored = {"quality_score": quality or 9, "quality_note": "Demo: the reviewer asked for a low score." if quality else "A one-line change with nothing extra.",
              "confidence_agreement": "agree", "key_changes": []}

    def verdict(status, reason, summary="Appends a line to FACTORY_DEMO.md.", notes=""):
        say(status=status, reason=reason, summary=summary, notes=notes, **scored)

    asked = plan.split("Change requests so far")[1:]
    unmet = [word for word in required(asked[0]) if f"requested {word}" not in text] if asked else []
    panels, terms = panels_of(text)
    if unmet:
        verdict("reject", "The patch drops what an earlier change request asked for.", notes="\n".join(f"An earlier change request is no longer met: DEMO_REQUIRE:{w}" for w in unmet))
    elif panels:
        verdict(*(("reject", "A changed panel shows an internal term.") if terms else ("approve", "The changed panel follows the UI text rules.")),
                summary="Adds a demo panel under web/.", notes="\n".join(terms + panels))
    elif "DEMO_REVIEW_REJECT" in f"{title}\n{plan}":
        verdict("reject", "The demo asked for a rejected review.", notes="The demo asked for a rejected review.")
    elif "DEMO_REVIEW_UNSURE" in title:
        verdict("unsure", "The demo asked for an unsure review.", notes="The demo cannot tell.")
    else:
        verdict("approve", "A one-line change that the check command passed.", summary="Appends one line to FACTORY_DEMO.md naming the task.")


# ---- integrate, sync, undo, ship ------------------------------------------------

def strip_markers(dir):
    """The stub's whole conflict resolution: keep both sides."""
    for path in git(dir, "diff", "--name-only", "--diff-filter=U").splitlines():
        full = os.path.join(dir, path)
        write(full, "".join(line for line in read(full).splitlines(keepends=True) if not re.match(r"(<<<<<<<|=======|>>>>>>>)", line)))
    git(dir, "add", "-A")


def continue_with_both_sides(dir, step):
    """Runs `git <step> --continue` until it finishes, keeping both sides of each conflict."""
    for _ in range(50):
        if not git(dir, "diff", "--name-only", "--diff-filter=U"):
            return True
        strip_markers(dir)
        if git(dir, *step, "--continue", check=False).returncode == 0:
            return True
    return False


def integrate(ids, patches, base):
    ids, patches = ids.split(), patches.split()
    dir = scratch("integrate")
    git(dir, "checkout", "--quiet", "-B", "landed", base)
    commits, result = [], {"status": "landed", "failed_id": "", "output": ""}
    for id, patch in zip(ids, patches):
        applied = git(dir, "am", "--3way", "--quiet", patch, check=False)
        if applied.returncode != 0 and not (git(dir, "diff", "--name-only", "--diff-filter=U") and continue_with_both_sides(dir, ["am"])):
            git(dir, "am", "--abort", check=False)
            result = {"status": "unresolved", "failed_id": id, "output": (applied.stderr or applied.stdout).strip()[-3000:]}
            break
        text = read(os.path.join(dir, "FACTORY_DEMO.md"))
        if "NEEDS_REPAIR" in text and "check repaired" not in text:
            git(dir, "reset", "--quiet", "--hard", "HEAD~1")
            result = {"status": "failed", "failed_id": id, "output": "repair line missing"}
            break
        commits.append({"id": id, "commit": git(dir, "rev-parse", "HEAD")})
    bundle = ""
    if commits:
        git(dir, "bundle", "create", "--quiet", os.path.join(OUT, "landed.bundle"), f"{base}..landed")
        bundle = "landed.bundle"
    drop("integrate")
    say(status=result["status"], commits=commits, base_sha=base, failed_id=result["failed_id"], output=result["output"], changed=[], bundle=bundle)


def rewrite(dir, onto, head, name, replay):
    """Replays `replay` (old commits, oldest first) and says old -> new."""
    onto = git(dir, "rev-parse", onto)
    new = git(dir, "rev-list", "--reverse", f"{onto}..HEAD").splitlines()
    tip = git(dir, "rev-parse", "HEAD")
    bundle = ""
    if tip != onto:
        git(dir, "branch", "--force", "rewritten", tip)
        git(dir, "bundle", "create", "--quiet", os.path.join(OUT, name), f"{onto}..rewritten")
        bundle = name
    return tip, dict(zip(replay, new)), bundle


def sync(upstream, branch):
    head = git(WS, "rev-parse", "HEAD")
    inside = lambda old, new: git(WS, "merge-base", "--is-ancestor", old, new, check=False).returncode == 0
    if inside(upstream, head):
        return say(status="in-sync", head=head, rewritten={}, summary=f"The clone already has your {branch}.", bundle="")
    if inside(head, upstream):
        return say(status="fast-forwarded", head=upstream, rewritten={}, summary=f"The clone had no unshipped commits, so it fast-forwards to your {branch}.", bundle="")
    dir = scratch("sync")
    replay = git(WS, "rev-list", "--reverse", "--no-merges", f"{upstream}..{head}").splitlines()
    git(dir, "checkout", "--quiet", "--detach", head)
    if git(dir, "rebase", "--quiet", upstream, check=False).returncode != 0 and not continue_with_both_sides(dir, ["rebase"]):
        drop("sync")
        return say(status="unresolved", head=head, rewritten={}, summary="A commit of the factory conflicts with your branch, and the stub could not resolve it.", bundle="")
    tip, rewritten, bundle = rewrite(dir, upstream, head, "synced.bundle", replay)
    drop("sync")
    say(status="rebased", head=tip, rewritten=rewritten, summary=f"Replayed {len(replay)} commit(s) onto {upstream[:10]}", bundle=bundle)


def undo(id, commit, shipped):
    head = git(WS, "rev-parse", "HEAD")
    dir = scratch(f"undo-{id}")
    git(dir, "checkout", "--quiet", "--detach", head)
    subject = git(dir, "log", "-1", "--format=%s", commit)
    if shipped != "true":
        replay = git(WS, "rev-list", "--reverse", f"{commit}..{head}").splitlines()
        if git(dir, "rebase", "--quiet", "--onto", f"{commit}~1", commit, check=False).returncode == 0:
            tip, rewritten, bundle = rewrite(dir, f"{commit}~1", head, "undone.bundle", replay)
            drop(f"undo-{id}")
            return say(status="undone", head=tip, rewritten=rewritten, patch="", base_sha=head, summary=f"Dropped {id}'s commit.", bundle=bundle)
        git(dir, "rebase", "--abort", check=False)
        git(dir, "reset", "--quiet", "--hard", head)
    git(dir, "revert", "--no-commit", commit)
    git(dir, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", f'Undo "{subject}"', "-m", f"This takes {commit} out.")
    write(os.path.join(OUT, "undo.patch"), subprocess.run(["git", *FORM, "--binary", "-1", "HEAD"], cwd=dir, capture_output=True, text=True, check=True).stdout)
    drop(f"undo-{id}")
    say(status="needs_change", head=head, rewritten={}, patch="undo.patch", base_sha=head, summary=f"{commit} is already in your checkout, so it is taken out with a new commit")


def ship(commit, target, branch):
    def refuse(reason):
        say(status="refused", commit=commit, steps=[], reason=reason)

    if not os.path.isdir(target):
        return refuse(f"your checkout {target} is not a directory")
    if git(WS, "cat-file", "-e", f"{commit}^{{commit}}", check=False).returncode != 0:
        return refuse(f"the factory's clone has no commit {commit}")
    current = git(target, "symbolic-ref", "--quiet", "--short", "HEAD", check=False).stdout.strip()
    if current != branch:
        return refuse(f"your checkout is on '{current or 'a detached commit'}', not '{branch}'")
    changes = git(target, "status", "--porcelain", "--untracked-files=no")
    if changes:
        count = len(changes.splitlines())
        return refuse(f"your checkout has uncommitted changes in {'1 file' if count == 1 else f'{count} files'}")
    mine = git(target, "rev-parse", "HEAD")
    if git(WS, "merge-base", "--is-ancestor", mine, commit, check=False).returncode != 0:
        return refuse(f"your {branch} has commits the factory's clone has not taken yet; ship again once it has synced")
    git(target, "fetch", "--quiet", WS, branch)
    git(target, "merge", "--quiet", "--ff-only", commit)
    say(status="shipped", commit=commit, steps=[f"Pulled {commit} into your checkout."], reason="")


# ---- the host defs and the rest ---------------------------------------------------

def save_files(source_dir, message):
    source = os.path.realpath(source_dir)
    removals = os.path.join(source, "factory-delete.txt")
    removed = [line.strip() for line in read(removals).splitlines() if line.strip()]
    copied = []
    for root, _dirs, files in os.walk(source):
        for name in files:
            path = os.path.join(root, name)
            if path != removals:
                copied.append(os.path.relpath(path, source).replace(os.sep, "/"))
    for rel in copied + removed:
        parts = rel.split("/")
        if parts[0] != ".jaiph" or ".." in parts or "" in parts or len(parts) < 2 or rel.lower().startswith((".jaiph/runs/", ".jaiph/factory/state/", ".jaiph/tmp/")):
            sys.exit(f"refusing to touch a path outside .jaiph: {rel}")
    if not copied and not removed:
        sys.exit("nothing to save")
    for rel in copied:
        write(os.path.join(WS, rel), read(os.path.join(source, rel)))
    if removed:
        git(WS, "rm", "-r", "-q", "-f", "--ignore-unmatch", "--", *removed)
    if copied:
        git(WS, "add", "-f", "--", *copied)
    if git(WS, "diff", "--cached", "--quiet", check=False).returncode == 0:
        sys.exit("the files are identical to what is already committed")
    git(WS, "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", message)
    say(commit=git(WS, "rev-parse", "HEAD"), files=" ".join(sorted(copied + removed)))


def validate_landed(id, base):
    say(commit=git(WS, "rev-parse", "HEAD"))


def reading(variable, parse):
    command = os.environ.get(variable, "")
    done = subprocess.run(["bash", "-c", command], capture_output=True, text=True) if command else None
    return parse(done) if done and done.returncode == 0 else None


def capacity(credentials):
    def usage(done):
        found = lambda label: (re.search(label + r"[^:\n]*:\s*(\d+)% used", done.stdout) or [None, None])[1]
        return {"session": int(found("Current session")), "week": int(found("Current week \\(all models\\)") or 0)}

    quota = reading("FACTORY_USAGE_CMD", usage)
    cursor = "CURSOR_API_KEY" in credentials.split() or reading("FACTORY_CURSOR_CMD", lambda done: True) is True
    readings = {"claude": {"logged_in": quota is not None, "quota": quota or {}}, "cursor": {"logged_in": cursor, "quota": {}}}
    tiers, why = {}, []
    for tier, claude, other, week in (("deep", "claude:opus", "cursor:grok-4.7", 85), ("quick", "claude:sonnet", "cursor:grok-4.6", 95)):
        full = quota and (quota["session"] > 90 or quota["week"] > week)
        if quota and full:
            why.append(f"Claude's session is at {quota['session']}% (limit 90%)" if quota["session"] > 90 else f"Claude's week is at {quota['week']}% (limit {week}%)")
        tiers[tier] = claude if quota and not full else other if cursor else ""
    ok = any(tiers.values())
    say(ok=ok, why="" if ok else "; ".join(dict.fromkeys(why)) or "no agent is logged in", tiers=tiers, readings=readings)


def capacity_quota(credentials, out_of_quota):
    capacity(credentials)


def selfcheck():
    run = lambda *argv: subprocess.run(argv, capture_output=True, text=True).stdout.strip()
    say(workspace=WS, git=run("git", "--version"), branch=run("git", "-C", WS, "symbolic-ref", "--short", "HEAD"), head=run("git", "-C", WS, "rev-parse", "--short", "HEAD"),
        dirty=bool(run("git", "-C", WS, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no")), origin=bool(run("git", "-C", WS, "remote", "get-url", "origin")),
        scratch_dir=SCRATCH, scratch_writable=bool(SCRATCH) and os.access(SCRATCH, os.W_OK), workspace_writable=os.access(WS, os.W_OK),
        tools={name: False for name in ("node", "npm", "python3", "claude", "cursor-agent", "gh")}, container=False, uid=os.getuid())


def ask(question, history, context):
    if "DEMO_ASSISTANT_EMPTY" in question:
        return say(answer="")
    issues = re.findall(r"^\s*- (I-\d+) \[", context, re.M)
    say(answer=f"Demo answer to: {question}\n\n- The snapshot lists {len(issues)} issue(s): {', '.join(issues)}.")


def doctor(symptom, run_id, run_def, issue):
    """Kills the stub's held build of `issue` (the one DEMO_HANG makes), else leaves the run alone."""
    held = []
    if os.path.exists(os.path.join(SCRATCH, f"build-{issue}.hang")):
        for entry in os.listdir("/proc"):
            if entry.isdigit() and int(entry) != os.getpid():
                argv = read(f"/proc/{entry}/cmdline").split("\0")
                if len(argv) > 3 and argv[1].endswith("stub.py") and argv[2:4] == ["build", f"a:{issue}"]:
                    held.append(int(entry))
    for pid in held:
        try:
            os.kill(pid, 15)
        except OSError:
            pass
    say(diagnosis="The run's agent waits on a process that never returns." if held else "The run shows no hung process or stale lock.",
        action="killed" if held else "none", details=f"Stub doctor: run processes {' '.join(map(str, held)) or 'none'}.")


def audit(kind):
    findings = {
        "security": ("Quote the branch name before passing it to the shell", "high", "scripts/release.sh:12", "demo/unsafe-shell-interpolation"),
        "docs": ("Document the --dry-run flag in the README", "medium", "README.md:1", "undocumented-dry-run"),
        "deps": ("Upgrade left-pad to a maintained release", "low", "package.json", "left-pad-unmaintained"),
        "health": ("Add a test for the empty-input path", "low", "src/", "untested-empty-input"),
    }
    if kind == "chaos":
        return say(source="chaos", summary="Stub: no chaos run.", findings=[])
    if kind == "improvement":
        items = [
            {"title": "Stop the repeated check failure", "severity": "high", "location": "flows/build.jh", "fingerprint": "improvement:repeated-check-failure", "body": "run_check fails the same way across runs."},
            {"title": "Split the conflict hot spot in src/app.js", "severity": "medium", "location": "src/app.js", "fingerprint": "improvement:conflict-hot-spot-app", "body": "src/app.js conflicts in more than one run."},
            {"title": "Stop the repair loop in flows/build.jh", "severity": "medium", "location": "flows/build.jh", "fingerprint": "improvement:repair-loop-in-build", "proposal": "flows", "body": "The repair loop repeats the same check failure."},
        ]
        return say(source="improvement", summary="Stub improvement audit: three findings.", findings=items)
    title, severity, location, fingerprint = findings[kind]
    say(source=kind, summary=f"Stub {kind} audit: one finding.", findings=[{
        "title": title, "severity": severity, "location": location, "fingerprint": f"{kind}:{fingerprint}",
        "body": "Found by the stub so triage has a finding to act on."}])


def main():
    name, args = sys.argv[1], [arg[2:] for arg in sys.argv[2:]]
    {"triage": triage, "build": build, "rewire": rewire, "review": review, "integrate": integrate, "ship": ship, "sync": sync,
     "undo": undo, "save_files": save_files, "capacity": capacity, "capacity_quota": capacity_quota, "selfcheck": selfcheck, "ask": ask, "doctor": doctor,
     "validate_landed": validate_landed, "import": lambda kind, project: say(summary=f"Stub {kind} import: no request sent."),
     "audit": audit, "agent_ping": lambda: print("pong")}[name](*args)


if __name__ == "__main__":
    main()
