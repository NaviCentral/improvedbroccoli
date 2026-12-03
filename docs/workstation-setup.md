# Workstation setup

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

What to install and do on the primary workstation to develop, check and run improvedbroccoli. None of it travels with a clone of the repo. Windows 11 x64 is the only platform until the server phase brings clients on other platforms; the box will run Windows 11 x64 too (decision 16). The setup is adapted from KaDesk's and KVoo's setup guides, with every demo-environment step dropped (Kenning's decision 24).

## The machine

- **The primary workstation** is **Kusanagi**, Windows 11 Pro x64, from 2026-12-03 (decision 56, in place of tara; decision 24 says what the primary is). improvedbroccoli is developed, checked and run there, its read-only key is made there, and the owner trades from it, on Kalshi's own site (decision 53). The repo is at `C:\Users\stebe\dev\improvedbroccoli`. Kusanagi is the PC the import was made on (2026-11-29). On Kusanagi:
  - **Its clone dated from the import.** It was brought up to date on 2026-12-03:
    - `git pull` fast-forwarded 107 commits.
    - `pnpm install --frozen-lockfile` linked the workspace packages, `detect` among them, and turned on the pre-push hook.
    - Electron's program then had to be fetched by hand (step 5 under "The repo").
    - Node.js there is 24.22.1.
  - **Its global git email is a personal address:** set the repo's own identity (`git config user.name NaviCentral` and
    `git config user.email 351657433+NaviCentral@users.noreply.github.com` in the repo) and check `git config user.email` before a commit.
  - **fluffyfiesta runs there too** (decision 6): improvedbroccoli keeps its own data and keys folder (`%APPDATA%\improvedbroccoli`), its
    `IMPROVEDBROCCOLI_` variables, its Playwright port (5299) and its own mutation worktree folder; neither app is pointed at the other's.
  - **It had no improvedbroccoli data folder** on 2026-12-03. The app makes one at its first start. Nothing is copied from tara
    (decision 56: the owner chose a fresh one).
  - **Keys don't travel.** A simulated run needs none (`$env:IMPROVEDBROCCOLI_SYNTHETIC = '1'; pnpm start`). The read-only key for
    production is made on Kusanagi, in the Key panel. A setup offers to delete the other improvedbroccoli keys Kalshi lists, after the
    owner confirms ([desktop.md](desktop.md), "Keys"). tara's "improvedbroccoli read" is among them, and so is the old "improvedbroccoli
    trading" if it is still there.
- **tara,** Windows 11 Pro x64, was the primary workstation from its setup on 2026-11-30 to 2026-12-03 (decisions 24 and 26). The cut-over, the perps money path and the cut ran there. It holds what improvedbroccoli made there:
  - its data folder: the ledger, the recordings and the owner's own files;
  - its read key;
  - the old trading key's files, until a start since decision 53 removes them.

  Its data folder stays on tara and isn't copied (decision 56). Its ledger keeps the record of the app's past orders (decision 53,
  165a). Its read key goes from Kalshi if the owner accepts the offer at Kusanagi's read-key setup. fluffyfiesta isn't installed on tara.
- **The screen** is at least 1920×1080 at 100% scaling (Kenning's decision 10). The page is laid out for it.
- **Friday,** the second PC, is no longer used: it ran Kenning's research service, which improvedbroccoli cuts (fluffyfiesta's decision 7).
- **improvedbroccoli's data folder** is `%APPDATA%\improvedbroccoli`. It holds the settings, the recorded market data, the ledger, the owner's own files and the keys. It is not in the repo, and Claude never reads it in bulk (the data boundary in CLAUDE.md).
- **Claude Code's memory** (`%USERPROFILE%\.claude\projects\...\memory`) is per folder and per PC. What Claude needs in every session is in CLAUDE.md and these docs.
- **If the PC changes,** the ledger, the raw recordings and the owner's own files (with their backups) can't be rebuilt from Kalshi: copy them with the app closed. Keys don't travel; set the read key up again. The move to tara (decision 24) copied nothing: improvedbroccoli had no keys, ledger or owner's files of its own then. The move to Kusanagi (decision 56) copied nothing either: the owner chose a fresh data folder there.
- **Files that aren't in git.** `.claude/settings.local.json` holds this PC's own Claude Code permissions.

## Tools

| What | Version | What it's for |
|---|---|---|
| **Git for Windows** | a current release | The repo. It brings Git Bash, which Claude Code's shell uses. |
| **GitHub CLI** (`gh`) | a current release | Signing in to the repo, `NaviCentral/improvedbroccoli`. |
| **Node.js 24** | 24.22.0 or later, not 25 | Building, testing and running the app. Node 24 still ships Corepack, which supplies pnpm. Node 25 and later don't. The repo's `engines` field requires 24.22.0 or later, below 25. |
| **pnpm**, through Corepack | pinned by `packageManager` in `package.json` (12.14.0 today) | The package manager. Nothing else to install. |
| **Python 3** | any recent 3 | The mutation scripts (`tools/mutation`) and the docs link check (`tools/docs`). |
| **Windows PowerShell 5.1** | built into Windows | Scripts that call `powershell`, with `-ExecutionPolicy Bypass` so the execution policy needs no change. |
| PowerShell 7 (optional) | | Claude Code's PowerShell tool. |
| VS Code with the Claude Code extension (optional) | | How the owner works with Claude. |

**Not needed:**
- **Visual Studio or its C++ build tools.** improvedbroccoli has no native modules: `node:sqlite` is part of Electron's Node.
- **A separate pnpm install,** and any global npm packages.

**Notes on installing:**
- **Node.js:** download the Node.js 24 Windows installer (`.msi`, x64) from nodejs.org, or install it with winget, naming the version (tara has 24.22.3, installed so on 2026-11-30; winget fetches nodejs.org's own installer and checks its hash):

  ```
  winget install OpenJS.NodeJS.24 --version 24.22.3 --exact
  ```

  Then turn on Corepack once, in a new terminal **run as administrator**: Node's folder is under `C:\Program Files`, and in an ordinary terminal `corepack enable` fails with `EPERM`.

  ```
  corepack enable
  ```

  Corepack downloads the pinned pnpm the first time `pnpm` runs in the repo. It may ask to confirm.
- **Python:** tick "Add python.exe to PATH" in the installer. Then check that `python --version` prints 3.x, not the Microsoft Store's stand-in.
- **Check everything** in a new terminal: `git --version`, `gh --version`, `node --version`, `python --version`. Run `pnpm --version` inside the repo.

## The repo

1. **Sign in to GitHub as NaviCentral:**

   ```
   gh auth login
   gh auth setup-git
   ```

   Approve the code in a browser signed in as NaviCentral. `setup-git` lets plain `git` use that login.
2. **Clone the repo** (`NaviCentral/improvedbroccoli`, public):

   ```
   git clone https://github.com/NaviCentral/improvedbroccoli.git
   cd improvedbroccoli
   ```
3. **Set the commit identity for this repo only:**

   ```
   git config user.name "NaviCentral"
   git config user.email "351657433+NaviCentral@users.noreply.github.com"
   ```
4. **Install the dependencies.** The install also turns on the pre-push hook: the `prepare` script runs `git config core.hooksPath .githooks`.

   ```
   pnpm install --frozen-lockfile
   ```

   Always use `--frozen-lockfile`. A change to the dependencies is a commit of its own, with the new lockfile.
5. **Check that Electron's own program arrived,** after every install:

   ```
   Test-Path node_modules\electron\dist\electron.exe
   ```

   If that prints `False`, fetch it by hand, then check again:

   ```
   node node_modules/electron/install.js
   ```

Line endings need no setting. `.gitattributes` normalizes the files to LF, and keeps `.ps1`, `.bat` and `.cmd` files CRLF.

**Why check Electron:**
- pnpm blocks dependencies' install scripts by default, so `pnpm-workspace.yaml` allows Electron's.
- Even so, KVoo's installs sometimes left the program out, and KaDesk's doc kept the check. Check after every install.

**If tests suddenly fail with "Cannot find package"** after agents ran, check `node_modules` before the code. To repair it:

```
pnpm install --frozen-lockfile --prefer-offline
node node_modules/electron/install.js
```

**If pnpm reports "Agent skills awaiting approval"**, leave them unapproved and don't run `pnpm approve`. Approving can make the next install link a package's AI-agent instructions into `.claude/skills`, where Claude Code loads them. An "Update available" notice for pnpm is safe to ignore: `packageManager` pins the version.

## Keys

- **improvedbroccoli holds one key, the read key** (decision 53, 2026-12-02; 160a). The owner types a one-off full-access key into "Set up the read key", and improvedbroccoli makes one key on Kalshi, "improvedbroccoli read", then deletes the one-off key (decision 29). It makes no key that can trade or move money.
- **Keys are never kept in files.** No key goes in the repo, in a script, in an environment variable or in a doc. The app stores its keys encrypted with Electron's `safeStorage`, which on Windows ties them to the Windows account on this PC. A copied key folder can't be decrypted elsewhere.
- **Rotation deletes only that one name,** "improvedbroccoli read", and, on a computer set up before decision 53, the old "improvedbroccoli trading" after the owner confirms. The old key files (`trading.enc`, `perps.json`) go by themselves at the app's next start ([desktop.md](desktop.md), "Keys").
- **Claude never reads keys.** It also doesn't read or upload the data folder's database, recordings or logs in bulk.
- **If this PC is retired,** delete its keys on Kalshi's API keys page; nothing in the app does it for another PC.
- **Kalshi's production API only,** even in development (Kenning's decision 24). Kalshi's demo environment isn't used and its code is removed (Kenning's decision 28), so there are no demo keys. Tests and CI use the simulated Kalshi.

## Running

**From the repo folder:**

```
pnpm typecheck
pnpm test
```

- **`pnpm typecheck`** prints nothing past its command line when the code is clean.
- **`pnpm test`** passes every test, against the simulated Kalshi. Run one file with `pnpm -s test <file>`, never `npx vitest`. Claude Code runs tests from its Bash tool: on tara, `pnpm test` from its PowerShell tool once printed nothing and reported success for a run with a failing test (2026-11-30). On tara the whole suite takes about 51 s of the hook's one-minute budget, and a first, cold run took 61 s. On Kusanagi it took 16 s (2026-12-03, 8,899 tests).
- **The other checks** (`pnpm check:links`, `check:standalone`, `check:mutation`, `check:guarded`, and `check:budgets`, which reports Kenning's decision 23's test budgets) each end with a one-line summary of problems found. The pre-push hook runs them, with the typecheck and the tests, before every push, with the test budgets enforced, and CI runs all of them again after it but the budgets (CI runs while the repo is public, the owner's temporary fix for GitHub billing, 2026-11-23; see [checkpoints.md](checkpoints.md)).
- **`pnpm test:ui`** runs the page's Playwright tests against the fake core. The first time on a machine, fetch the browser with `pnpm exec playwright install chromium`.
- **`pnpm start`** runs improvedbroccoli from the source, for development. It talks to Kalshi's production, so what it shows and does is real. Electron Forge draws its own screen, with the app's lines in an App tab; that screen is cleared when the app exits, taking the last lines with it. Its `q` key and Ctrl+C stop Forge rather than close improvedbroccoli cleanly, so end a run by closing improvedbroccoli's window.
- **`pnpm start:plain`** runs the same without Forge's screen (its input comes from `NUL`, so Forge prints plain lines), and every line of the app stays in the terminal. The checkpoints use it. Ctrl+C ends improvedbroccoli abruptly in either mode, so close improvedbroccoli's window instead.
- **The packaged build:** `pnpm --filter @improvedbroccoli/desktop package` (about 10 s) writes the packaged app to `apps/desktop/out/improvedbroccoli-win32-x64/improvedbroccoli.exe`. Build it first: `pnpm check:packaged` runs on that build, and its logs and `summary.json` go to `%TEMP%\improvedbroccoli-checks`.
- **The simulated Kalshi** starts with `IMPROVEDBROCCOLI_SYNTHETIC` ([desktop.md](desktop.md)). Tests and CI use it, and the packaged check carried from KaDesk, `pnpm check:packaged a` (about 3 minutes), runs the packaged app against it in a throwaway profile under `%TEMP%`, with no keys and nothing of yours touched.

**Launching `electron.exe` by hand from a terminal inside VS Code:** first remove the variable `ELECTRON_RUN_AS_NODE`, which VS Code's extension host sets for its terminals:

```
Remove-Item Env:ELECTRON_RUN_AS_NODE
```

Otherwise Electron runs as plain Node. A script that starts Electron for you may not be affected.

**During a packaged run,** leave the mouse and keyboard alone, don't lock the screen, and run no agents. Some steps make real clicks and key presses. The PC mustn't go to sleep, and if you're connected by Remote Desktop, a minimised or disconnected window makes the real-click steps fail.

**No check places an order** since decision 53 (2026-12-02): the app places none. (History: every check that placed a real order ran only in the app on the primary workstation, with 1 contract or a far post-only order, and had the owner's go each time, Kenning's decisions 25 and 26.)
