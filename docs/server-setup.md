# Set up the factory on a fresh server

**Summary.** The tutorial on this page takes a new Ubuntu 26.04 LTS server to a running factory on a private GitLab repository, in about an hour. You reach the factory and the deployed web app only through an SSH tunnel, and the server accepts no other connections. At the end, pressing Ship pushes the landed work to GitLab and publishes the web app on the server.

You will set up these parts:

- The factory runs as a user named `factory` under systemd, on `127.0.0.1:7433`.
- Agents run in Docker, and every change they make lands as a commit in the factory's own clone ([isolation](isolation.md)).
- Ship pulls that commit into a checkout on the server, pushes it to GitLab, and copies the web build to `/srv/webapp`.
- Caddy serves `/srv/webapp/current` on `127.0.0.1:8080`.
- A schedule brings labelled GitLab issues into the factory and posts each outcome back on the issue.

Replace `group/myapp` with your GitLab project, `gitlab.com` with your GitLab host, and `<your-vps-IP>` with the server's address wherever they appear.

## Before you start

Have these ready on your laptop:

- A server with 4 vCPU, 8 GB of RAM and 80 GB of disk, running Ubuntu 26.04 LTS.
- A Claude token. Run `claude setup-token` and keep the value it prints.
- An empty private GitLab project, e.g., `group/myapp`.

Make an SSH key for the server, and install its public key for root, either in your provider's panel or with `ssh-copy-id`:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_factory_vps -C factory-vps
ssh-copy-id -i ~/.ssh/id_ed25519_factory_vps.pub root@<your-vps-IP>
```

Add a host entry to `~/.ssh/config`. The entry logs in as `factory`, the user you create in step 1, and opens both tunnels:

```
Host factory-vps
  HostName <your-vps-IP>
  User factory
  IdentityFile ~/.ssh/id_ed25519_factory_vps
  IdentitiesOnly yes
  LocalForward 7433 127.0.0.1:7433
  LocalForward 8080 127.0.0.1:8080
```

Run `ssh -i ~/.ssh/id_ed25519_factory_vps root@<your-vps-IP>`. You should get a root shell without a password prompt. Check it before step 1, because step 1 turns password logins off.

## How to run the scripts

Every step below gives a script and says how to save it on the server, what to set in it, and how to run it. You save a script with an editor on the server, e.g., `nano setup-root.sh`, by pasting it in and saving the file. Every script starts with `set -euo pipefail`, so it stops at the first command that fails, and you can run it again after you fix the cause.

## Step 1. Prepare the server

1. Log in to the server as root with `ssh -i ~/.ssh/id_ed25519_factory_vps root@<your-vps-IP>`.
2. Save the script below on the server as `setup-root.sh`, e.g., with `nano setup-root.sh`. It has no variables to set.
3. Run it with `bash setup-root.sh`.

```bash
#!/usr/bin/env bash
# setup-root.sh, run as root. Creates the factory user, allows only SSH key
# logins, and installs git, Node 24, Docker, Caddy, the factory, Jaiph and Claude Code.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run this script as root" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get -y full-upgrade
# minisign verifies the signature of the Jaiph release.
apt-get install -y git rsync curl build-essential unattended-upgrades docker.io docker-buildx caddy minisign

id factory >/dev/null 2>&1 || adduser --disabled-password --gecos "" factory
install -d -m 700 -o factory -g factory /home/factory/.ssh
install -m 600 -o factory -g factory /root/.ssh/authorized_keys /home/factory/.ssh/authorized_keys
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' \
  > /etc/ssh/sshd_config.d/10-hardening.conf
sshd -t
systemctl reload ssh
ufw default deny incoming
ufw allow OpenSSH
ufw --force enable

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null \
  || { curl -fsSL https://deb.nodesource.com/setup_24.x | bash -; apt-get install -y nodejs; }
usermod -aG docker factory
# The factory goes into ~/.local as its own user, so it can update itself.
su - factory -c 'npm install -g --prefix ~/.local @jaiph/factory'

# Jaiph 0.16.4 is the version in the worker image of factory 0.1.0.
su - factory -c 'curl -fsSL https://jaiph.org/install | bash && ~/.local/bin/jaiph use 0.16.4'
su - factory -c 'curl -fsSL https://claude.ai/install.sh | bash'
su - factory -c '~/.local/bin/jaiph --version && docker ps && command -v jaiph-factory'
```

The last line should print 0.16.4, an empty container list, and the path of `jaiph-factory`. The Jaiph version on the server has to match the [worker image](isolation.md#the-worker-image). Membership of the `docker` group gives root access to the machine, so give it to `factory` and to nobody else.

## Step 2. Log in to Claude on the server

Run `ssh factory-vps` from your laptop. You should get a shell as `factory`, which has no sudo. Run `claude`, type `/login`, and open the printed address on your laptop. The factory reads your plan's usage through this login ([capacity gate](capacity.md#capacity-gate)).

## Step 3. Connect the server to GitLab

1. Log in to the server as `factory` with `ssh factory-vps`.
2. Save the script below on the server as `gitlab-key.sh`, e.g., with `nano gitlab-key.sh`.
3. Set `GITLAB_HOST` at its top to your GitLab host, e.g., `gitlab.com` or `gitlab.example.com`.
4. Run it with `bash gitlab-key.sh`, and copy the public key it prints for the GitLab settings below.

```bash
#!/usr/bin/env bash
# gitlab-key.sh, run as factory. Makes the server's SSH key and trusts the GitLab host.
set -euo pipefail
[ "$(id -un)" = factory ] || { echo "run this script as the factory user" >&2; exit 1; }
GITLAB_HOST=gitlab.com

[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519 -C factory-vps
ssh-keyscan "$GITLAB_HOST" >> ~/.ssh/known_hosts
cat ~/.ssh/id_ed25519.pub
```

In the GitLab project, make these settings:

1. In **Settings > Repository > Deploy keys**, add the public key and tick **Grant write permissions to this key**.
2. In **Settings > Repository > Protected branches**, add the deploy key to **Allowed to push and merge** on `main`. Ship pushes with this key, and GitLab rejects the push without this setting.
3. In **Settings > Access tokens**, create a project access token with the Reporter role and the `api` scope. Keep the token for step 5.

## Step 4. Put the idea in the repository and initialise the factory

Agents read the repository, so the product idea goes in before the first issue. The factory also needs a check command, the command that must pass before any change lands.

1. On your laptop, write the idea in a file named `idea.md`. Describe what the app does, the stack, and the commands every change has to keep passing, e.g., "Vite and TypeScript, with `npm test` and `npm run build`".
2. On your laptop, in the folder that holds `idea.md`, copy it to the server with `scp idea.md factory-vps:`.
3. Log in to the server as `factory` with `ssh factory-vps`.
4. Save the script below on the server as `init-repo.sh`, e.g., with `nano init-repo.sh`.
5. Set the variables at its top, as the table after the script describes.
6. Run it with `bash init-repo.sh`.

```bash
#!/usr/bin/env bash
# init-repo.sh, run as factory. Clones the project into ~/<project name>, adds the idea and
# the factory's workflows, and pushes both to main on GitLab.
set -euo pipefail
[ "$(id -un)" = factory ] || { echo "run this script as the factory user" >&2; exit 1; }
REPO=git@gitlab.com:group/myapp.git
APP_DIR="$HOME/$(basename "$REPO" .git)"
IDEA_FILE="$HOME/idea.md"
GIT_NAME="Your Name"
GIT_EMAIL=you@example.com
CHECK="npm ci && npm test && npm run build"

[ -f "$IDEA_FILE" ] || { echo "no idea file at $IDEA_FILE" >&2; exit 1; }
[ -e "$APP_DIR" ] || git clone "$REPO" "$APP_DIR"
cd "$APP_DIR"
if [ "$(git rev-parse --show-toplevel 2>/dev/null)" != "$(pwd -P)" ]; then
  echo "$APP_DIR is not the root of its own git clone; move it away and run again" >&2
  exit 1
fi
git config user.name "$GIT_NAME"
git config user.email "$GIT_EMAIL"
git rev-parse -q --verify HEAD >/dev/null || git symbolic-ref HEAD refs/heads/main
branch="$(git symbolic-ref --short HEAD)"
if [ "$branch" != main ]; then
  echo "the project is on branch $branch, not main; start from an empty GitLab project" >&2
  exit 1
fi
mkdir -p docs && cp "$IDEA_FILE" docs/idea.md
git add docs/idea.md
git diff --cached --quiet || git commit -m "Add the app idea"
jaiph-factory init --check "$CHECK"
git add .jaiph/factory .gitignore
git diff --cached --quiet || git commit -m "Add Jaiph Factory"
git push -u origin main
```

| Variable | Set it to |
|---|---|
| `REPO` | The SSH clone URL of your GitLab project, from **Code > Clone with SSH** |
| `GIT_NAME`, `GIT_EMAIL` | Your name and email. They are the author of the commits you make by hand in the checkout, this one and later workflow edits. The factory's own commits use `commit_author` ([configuration](configuration.md)) |
| `CHECK` | The command that must pass before a change lands. Keep it in line with the commands in `idea.md`. A project that does not use npm needs its own test and build commands here |

The script clones the project into a folder named after it in the home folder, `~/myapp` for `group/myapp`. That folder is your checkout, the one the factory takes your commits from and ships into. The script commits the idea as `docs/idea.md` and runs `jaiph-factory init`, which copies the factory's workflows into `.jaiph/factory`, writes the check command to `.jaiph/factory/factory.json`, and stores the token for the login link that step 5 prints. It then commits the workflows and pushes both commits to `main`. You can run it again after a failure, and it skips what is already done.

You should see two new commits on `main` in GitLab, "Add the app idea" and "Add Jaiph Factory".

If the script stops, the message says why:

- `Permission denied (publickey)` when cloning means GitLab doesn't accept the server's key. Check the deploy key from step 3.
- "the project is on branch ..., not main" means the GitLab project already has commits on another branch. The tutorial expects an empty project.

## Step 5. Run the factory under systemd

1. Log in to the server as root with `ssh -i ~/.ssh/id_ed25519_factory_vps root@<your-vps-IP>`.
2. Save the script below on the server as `factory-service.sh`, e.g., with `nano factory-service.sh`.
3. Set the variables at its top:
    - `PROJECT`: the folder name from step 4, e.g., `myapp`.
    - `GITLAB_API`: `https://gitlab.com/api/v4`, or `https://<your-gitlab-host>/api/v4` for a self-managed GitLab.
4. Run it with `bash factory-service.sh`. It asks for the Claude token and the GitLab project access token, so neither ends up in a file you wrote or in the shell history.

```bash
#!/usr/bin/env bash
# factory-service.sh, run as root. Stores the secrets, installs the systemd unit,
# starts the factory, and prints the login link.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run this script as root" >&2; exit 1; }
GITLAB_API=https://gitlab.com/api/v4
PROJECT=myapp
APP_DIR="/home/factory/$PROJECT"
FACTORY_BIN=/home/factory/.local/bin/jaiph-factory

read -rsp "Claude token: " claude_token; echo
read -rsp "GitLab project access token: " gitlab_token; echo
install -m 600 /dev/null /etc/jaiph-factory.env
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\nGITLAB_TOKEN=%s\nFACTORY_GITLAB_API=%s\n' \
  "$claude_token" "$gitlab_token" "$GITLAB_API" > /etc/jaiph-factory.env

cat > /etc/systemd/system/jaiph-factory.service <<EOF
[Unit]
Description=Jaiph Factory
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=factory
WorkingDirectory=$APP_DIR
EnvironmentFile=/etc/jaiph-factory.env
Environment=PATH=/home/factory/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$FACTORY_BIN start --workspace $APP_DIR --isolation docker
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now jaiph-factory
echo "Login link: http://127.0.0.1:7433/#token=$(cat "$APP_DIR/.jaiph/factory/state/token")"
```

The first start builds or pulls the worker image, which takes a few minutes, and `journalctl -u jaiph-factory -f` shows its progress. The unit follows [Run the factory under a supervisor](operations.md#run-the-factory-under-a-supervisor). systemd starts the launcher of `jaiph-factory start`, and the launcher runs the factory. That is what lets **Update** in the release banner install a new version and go back to the old one if it is not healthy ([updating](updating.md#the-release-check)).

On your laptop, run `ssh -N factory-vps` and open the login link. You should see the Floor.

## Step 6. Serve the web app on the loopback address

Create the folder that Ship copies each release into, and have Caddy serve the current release on `127.0.0.1:8080`.

1. Log in to the server as root with `ssh -i ~/.ssh/id_ed25519_factory_vps root@<your-vps-IP>`.
2. Save the script below on the server as `webapp.sh`, e.g., with `nano webapp.sh`. It has no variables to set.
3. Run it with `bash webapp.sh`.

```bash
#!/usr/bin/env bash
# webapp.sh, run as root. Creates /srv/webapp and serves its current release on 127.0.0.1:8080.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run this script as root" >&2; exit 1; }

install -d -o factory -g factory /srv/webapp /srv/webapp/releases
cat > /etc/caddy/Caddyfile <<'EOF'
http://127.0.0.1:8080 {
  root * /srv/webapp/current
  try_files {path} /index.html
  file_server
}
EOF
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

## Step 7. Teach Ship to deploy the web app

By default, Ship only pulls the landed work into your checkout. In this step you ask the factory to change its own ship flow, so Ship also pushes to GitLab and publishes the web build in `/srv/webapp`. Agents working on ordinary issues can't change the workflows, because the ship flow runs on the server outside the Docker sandbox. Triage sends such a request to a workflow edit, whose plan and patch always wait for your approval ([editing workflows](workflows.md#editing-workflows)).

1. On your laptop, keep the tunnel open with `ssh -N factory-vps`, and open the factory at `http://127.0.0.1:7433` in your browser. If the browser is not signed in, use the login link from step 5.
2. Open **Flows**, press **Edit with a prompt**, paste the instruction below, and press **Start**. The factory opens the new issue, and triage plans it as a workflow edit.
3. When the plan asks for your approval, check that it changes `ship.jh` and `factory.jh`, and press **Approve plan**.
4. When the issue asks for your review, read the patch to `ship.jh` and `factory.jh`, and press **Approve**.

```text
Extend .jaiph/factory/flows/ship.jh so Ship does these steps in order and
reports one line per step:

1. Keep the existing pull of the commit into the checkout, with its refusals.
2. Push the checkout's branch to its origin: git push --quiet origin <branch>,
   run in the checkout. The push uses the SSH key of the user the factory
   runs as, so add no secret and no ship_env.
3. In the checkout, run npm ci and npm run build. Copy dist/ into
   /srv/webapp/releases/<commit>. Then point /srv/webapp/current at that
   folder: create the link current.next and rename it over current with
   mv -T, so the switch happens only after the copy is complete. Delete all
   but the five newest folders under /srv/webapp/releases.

If the push or the deploy fails, return status failed with the steps done so
far and the reason. Change the first comment line above ship in factory.jh to
"Pulls, pushes to GitLab and deploys the web app."
```

You should see the issue reach Done, and `ship.jh` on the Flows page with the new push and deploy steps. The factory checked that the changed workflows compile, keep the def contract and load before it used them. Don't press **Ship** yet. The app has no `package.json` until step 9, so the deploy would fail.

To make the change yourself instead, open `ship.jh` on the Flows page, add the two scripts and `main` from [docs/examples/ship-gitlab-web.jh](examples/ship-gitlab-web.jh), and save.

## Step 8. Import issues from GitLab

`init` wrote a **GitLab issues** schedule in step 4, switched off. It files each open GitLab issue that has a label into the factory, and posts each outcome back on the GitLab issue. Only this schedule's runs get `GITLAB_TOKEN`, and agents never see it.

1. In the factory at `http://127.0.0.1:7433`, open **Schedules**.
2. On the **GitLab issues** row, open **More** and press **Edit**.
3. Set the arguments, tick **Enabled**, and press **Save**:
    - `project`: your project's path, e.g., `group/myapp`.
    - `label`: `factory`. Only issues with this label come in.
    - `trusted_authors`: your GitLab username. Issues from anyone else never land without your approval.
    - `write_back`: `yes`, so each outcome is posted on the GitLab issue as a note.

In GitLab, open an issue with the label `factory`, then open **More** on the schedule and press **Run now**. You should see the issue arrive in Triage. The arguments are described in [the GitLab import](schedules.md#the-gitlab-import-and-write-back).

## Step 9. Build and ship the first version

Open a GitLab issue with the label `factory`, or press **New issue** on the Floor of the factory at `http://127.0.0.1:7433`:

> Scaffold the app described in docs/idea.md, with one smoke test, so that `npm test` and `npm run build` pass. Add no features yet.

The issue moves through Triage, Plan, Build and Review. The scaffold adds dependencies and is larger than the size limit for landing without you, so the factory waits for your approval ([gates](gates.md)). Approve it, and when it reaches Done, press **Ship** in Ready to ship.

Open `http://127.0.0.1:8080` on your laptop, through the same tunnel. You should see the app, and the commit should be on `main` in GitLab.

## What you have now

You have a factory that takes GitLab issues, builds each one as a patch, waits for you where its [gates](gates.md) say so, and deploys on every Ship. File one issue per feature next. Some tasks build on this setup:

- If people also push to GitLab, pull their commits into `~/myapp` every few minutes with a crontab line for `factory`, `*/5 * * * * git -C ~/myapp pull --ff-only --quiet`. The factory takes new commits only from `~/myapp`.
- To ship on a clock, turn on **Ship every hour** from [the suggested schedules](schedules.md#suggested-schedules).
- If the check needs more tools than Node, such as Rust for a Tauri app, build your own [worker image](operations.md#change-the-worker-image).

## Move a server set up before 0.1.2

Until 0.1.2 this tutorial installed the factory as root into `/usr`, and the unit set `FACTORY_SUPERVISED=1`. Such a factory cannot update itself: its user cannot write where it is installed, and no launcher is there to apply an update. Move it once, as root on the server:

1. From 0.1.3 the factory needs Node 24 or newer. Check with `node --version`, and if it is older, run `curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y nodejs`.
2. Install the factory as the `factory` user into its home, then remove the root install:

   ```bash
   su - factory -c 'npm install -g --prefix ~/.local @jaiph/factory'
   npm uninstall -g @jaiph/factory
   ```

3. In `/etc/systemd/system/jaiph-factory.service`, delete the line `Environment=FACTORY_SUPERVISED=1`, and change `ExecStart` to start `/home/factory/.local/bin/jaiph-factory` with the same arguments as before.
4. Run `systemctl daemon-reload && systemctl restart jaiph-factory`, and watch `journalctl -u jaiph-factory -f` until it is listening.

You should see the new version in Settings, and a later release offers **Update** in its banner.
