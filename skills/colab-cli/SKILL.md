---
name: colab-cli
description: "Use this skill for Google Colab operations: auth, runtime lifecycle, remote Python execution, interactive shell sessions, file transfer, etc. Also triggers when the user needs a GPU/TPU, wants to run deep learning tasks remotely, or has any task that would benefit from a cloud GPU environment. Can also control a running Kaggle notebook session via its Kaggle Jupyter Server URL."
metadata:
  short-description: Use the `colab` CLI for auth, runtime, exec, shell, fs, usage, Drive, and Drive mount tasks
---

# Colab CLI

Use the `colab` command.

Treat `colab --help` and `colab <subcommand> --help` as the source of truth for exact flags. Use the guidance below to choose the right workflow quickly and consistently.

## Preconditions

- Confirm the CLI is available with `colab --help` if the environment is unclear.
- For `runtime`, `exec`, `fs`, and `usage`, check login state with `colab auth status` before acting.
- If Colab auth is missing, use `colab auth login` and explain that it opens a browser OAuth flow.
- `colab drive ...` uses a separate OAuth flow from `colab auth login`. The first Drive command may open a separate browser authorization step.
- `colab drive-mount` requires `COLAB_DRIVEFS_CLIENT_ID` and `COLAB_DRIVEFS_CLIENT_SECRET` environment variables. Without them the command group is hidden entirely; users must fall back to calling `drive.mount('/content/drive')` inside Python, which triggers an in-browser ephemeral OAuth flow on every new runtime.
- If the machine is behind a proxy, export the relevant proxy environment variables (e.g., `HTTPS_PROXY`) before calling `colab`.
- If the command is missing, ensure Node.js is installed, then clone the repository (e.g., `git clone https://github.com/Murphylo/colab-cli.git`), navigate into it, and run `npm install`, `npm run build`, and `npm link`.

## Default Workflow

1. Choose the surface:
   - Use `colab runtime`, `colab exec`, `colab shell`, and `colab fs` for runtime lifecycle, remote execution, interactive terminal access, and `/content` file transfer.
   - Use `colab drive` for Google Drive file management or when the user needs a large-file path outside direct runtime filesystem transfer.
2. Verify the relevant auth:
   - `colab auth status` for runtime-side operations.
   - Expect an independent OAuth prompt on first `colab drive ...` use.
3. Inspect context with `colab runtime available`, `colab runtime list`, or `colab usage` when the task depends on capacity, endpoint choice, or quota state.
4. Execute the requested operation. Note that restarting a runtime may be necessary during execution (e.g., after updating dependencies, when a command hangs, or to clear variables).
5. Destroy a runtime only when the user asks for it.

When a command could act on multiple runtimes, prefer identifying the target explicitly with `colab runtime list` before using `--endpoint`: without `--endpoint`, commands target the most recently created runtime, which may belong to another project. Use each runtime's note to find the one for the current task, and leave runtimes noted for other work alone.

## Exploratory / Unverified Workflows

When reproducing a project, running an unvalidated script, or otherwise executing untested code, do not compose a long pipeline and walk away:

- Break the task into small verifiable steps and inspect each step's output before launching the next. What counts as a step depends on the task.
- Avoid chaining multiple stages into a single `colab exec --background` or `colab shell --background` invocation while any stage is unproven — one typo or missing dep wastes the entire run.
- While a step is still unproven, poll with short waits (5–15s between `exec attach --no-wait` / `shell attach --no-wait`) so early failures surface fast. Only extend to 30s+ once the step is observably stable and the remaining time is genuine compute (e.g., model training).

## Runtime Semantics

- Runtime accelerators use Colab UI names such as `CPU`, `T4`, `A100`, `L4`, `G4`, `H100`, `v6e-1`, and `v5e-1`.
- Shapes are `standard` (default) or `high-ram`. Only CPU, T4 and A100 offer `high-ram`; for G4, H100, L4 and TPUs omit `--shape`. `colab runtime available` lists the shapes.
- Kernel types: `python3` (default), `r`, `julia`. Use `--kernel` with `create` to select a non-default kernel.
- For runtime hardware specifications and CU/hr rates, read [references/runtime-specs-and-rates.md](references/runtime-specs-and-rates.md).

## JSON Output (`--json`)

Most commands accept a global `--json` flag (`exec` and `shell` excluded). When set, spinners are suppressed and the result is written as a single JSON object to stdout. Use this for scripting and automation.

```bash
# Extract a folder ID reliably
FOLDER_ID=$(colab drive mkdir models --parent "$PARENT" --json | jq -r '.folderId')

# Extract a runtime endpoint
ENDPOINT=$(colab runtime create --accelerator T4 --shape standard --note "repo foo training" --json | jq -r '.endpoint')
```

Every JSON object includes a `command` field (e.g. `"drive.mkdir"`, `"runtime.create"`). Command-level failures return `{"error":"..."}` with a non-zero exit code.

Login commands (`auth login`, `drive login`, `drive-mount login`) in `--json` mode are **non-blocking**: they output `{"event":"auth_required","authType":"...","url":"...","timeoutSeconds":300}` and exit immediately. A background daemon waits for the OAuth callback (up to the timeout, which `COLAB_AUTH_TIMEOUT_SECONDS` changes in every login mode). After the user completes login in the browser, poll the corresponding `status --json` command to confirm success.

When building scripts that chain folder creation or runtime operations, always use `--json` to avoid parsing spinner output.

## Command Patterns

### Authentication

```bash
colab auth login
colab auth status
colab auth logout
colab auth list
```

Use `login` for first-time setup or expired Colab credentials. Use `status` as the first diagnostic step when runtime-side auth is in doubt.

To use a specific Colab account, set `COLAB_PROFILE` to its profile name or email on every command, or export it for the session: `COLAB_PROFILE=me@gmail.com colab runtime list`. Profiles are per-process, so accounts can run concurrently; `colab auth list` shows them and marks the active one (`default` is the profile used when the variable is unset). Runtimes are only visible from the profile that created them. `drive` and `drive-mount` credentials are shared across profiles. Never run `auth logout` just to change accounts: it revokes the token.

### Runtime Discovery And Lifecycle

```bash
colab runtime available
colab runtime versions
colab runtime create --accelerator CPU
colab runtime create --accelerator T4 --shape standard
colab runtime create --accelerator T4 --runtime-version 2025.10
colab runtime create --accelerator L4
colab runtime create --accelerator T4 --kernel r
colab runtime create --accelerator T4 --note "colqwen3 embedding for repo foo"
colab runtime list
colab runtime note "colqwen3 embedding, second pass" --endpoint <endpoint>
colab runtime resources --endpoint <endpoint>
colab runtime restart --endpoint <endpoint>
colab runtime destroy --endpoint <endpoint>
```

Use `available` before creation when the user wants to know what their account can launch. Use `versions` to list available runtime versions and their environment details (Python, PyTorch, etc.). Use `--runtime-version` with `create` to pin a specific version. Use `--kernel` to select a non-default kernel (`r` for R, `julia` for Julia). Use `resources` to check RAM, disk and GPU usage of a running runtime. Use `list` whenever endpoint selection matters; a `*` after an endpoint (`"origin": "external"` with `--json`) marks a runtime this CLI did not create and is not part of the endpoint. Always pass `--note` to `create`, naming the project and purpose, so that later sessions can tell runtimes apart; `list` shows it (`note` with `--json`, on `create` too). When a runtime's purpose changes or it has no note, set one with `colab runtime note "<text>" --endpoint <endpoint>` (`""` clears it). Always pass `--endpoint` to `note`, or it will overwrite the note of the most recently created runtime. Notes are local to the machine that created the runtime, so a runtime created elsewhere shows none and cannot be given one. When the task has explicit version pins (e.g. `requirements.txt` or `pyproject.toml`) and the native Python environment causes dependency conflicts, prefer installing `uv` on the runtime and running code under a `uv`-managed environment — this gives finer control than `--runtime-version` and does not require finding a matching image.

### Usage

```bash
colab usage
```

Use this when the user asks about subscription tier, remaining CCU balance, refill timing, or hourly burn rate.

### Remote Code Execution

```bash
colab exec "
x = 6 * 7
print('value:', x)
for i in range(3):
    print('row', i)
"
colab exec --file script.py
colab exec --endpoint <endpoint> "import torch; print(torch.cuda.is_available())"
colab exec --output-dir ./plots "import matplotlib.pyplot as plt; plt.plot([1,2,3]); plt.show()"
```

- Use inline code for short snippets.
- Use `--file` for multi-line scripts or when shell quoting would be fragile.
- **For complex code** with nested quotes, `$()`, or `$VAR`, omit both `[code]` and `-f` and pipe via stdin (e.g. heredoc) to bypass all local shell escaping. Stdin input is read raw without escape processing:
  ```bash
  colab exec <<'EOF'
  import os
  print(f"hello {os.environ['USER']}")
  EOF
  ```
- Use `--output-dir <dir>` to save image outputs (PNG, JPEG, GIF, SVG) to a specific directory. Without `--output-dir`, images are saved automatically to `~/.config/colab-cli/outputs/<serverId>/`. File names follow `exec<id>-output-<n>.<ext>` for cross-execution isolation. The saved file path is printed to the terminal.
- **Interactive input**: Code using `input()` or `getpass.getpass()` works transparently — prompts are forwarded to the terminal, user input is sent back to the kernel, and execution continues. Password prompts (`getpass`) suppress character echo automatically. In non-TTY contexts (e.g., piped stdin), an empty string is returned immediately.
- **Ctrl+C interrupt**: Pressing Ctrl+C during execution sends an interrupt signal to the Colab kernel (equivalent to the stop button in the Colab UI). The kernel raises `KeyboardInterrupt`, the traceback is printed, and the CLI exits with a non-zero status. A second Ctrl+C force-exits the CLI immediately. This also works during `input()` prompts — Ctrl+C interrupts the kernel instead of sending input.
- If the executed Python code raises an exception, `colab exec` exits non-zero.
- If the code starts background processes (`&`/nohup) that inherit the stdout/stderr pipes, `subprocess.run(capture_output=True)` waits until they exit, so the exec appears to hang forever even though the script finished. Start them as `setsid nohup cmd > log 2>&1 < /dev/null &`.
- If the code mounts Google Drive or requests an ephemeral Google credential, the foreground CLI may open a consent flow and continue after approval. If `colab drive-mount` was run beforehand, `drive.mount()` detects the existing mount and skips auth entirely.
- **Background execution** (`--background`): The CLI returns immediately with an exec ID (printed to stdout) while the kernel continues executing. Use `exec attach`, `exec list`, and `exec send` to monitor and interact with background executions. If background code triggers browser auth, the daemon stores the auth URL, snapshot/streaming attach commands print it, and the daemon retries credential propagation automatically every 5 seconds until the browser flow completes or times out. Only one execution (foreground or background) can run at a time — the Jupyter kernel is serial. For commands that must run alongside a long-running exec (GPU/memory diagnostics, file inspection, side tasks), use `colab shell` — it uses a separate TTY channel that is not subject to the kernel's serial execution.

### Background Execution Management

```bash
colab exec --background "import time; [print(i) or time.sleep(1) for i in range(60)]"
colab exec list
colab exec attach 1 --no-wait
colab exec attach 1 --tail 20
colab exec attach 1
colab exec send 1 --stdin "yes"
colab exec send 1 --interrupt
colab exec clear
colab exec clear 1
```

- Use `--background` to run long tasks without blocking the CLI (exec ID printed to stdout).
- Use `exec list` to see all executions and their status (`running`, `done`, `error`, `crashed`, `input`, or `auth`) and elapsed time.
- Use `exec attach <id> --no-wait` to get a snapshot of buffered output and exit immediately. If the execution is paused on browser auth, the stored OAuth URL is printed in that snapshot.
- Use `exec attach <id> --tail <n>` to get only the last N outputs (implies `--no-wait`, so `--no-wait` can be omitted).
- Use `exec attach <id>` (without `--no-wait`) to replay buffered output and continue streaming live output until the execution finishes. If the execution is paused on browser auth, streaming attach also prints the stored OAuth URL before waiting.
- Use `exec send <id> --stdin "value"` to respond to a pending `input()` prompt in a background execution.
- Use `exec send <id> --interrupt` to interrupt (Ctrl+C equivalent) a background execution.
- Use `exec clear` to remove all completed executions, or `exec clear <id>` to remove a specific one. Running and input-waiting executions are preserved.
- If `input()` is called during background execution with no client attached, execution waits until stdin is delivered via `exec send <id> --stdin` or a client attaches.
- `--interrupt` only delivers SIGINT to the kernel. Children spawned with `start_new_session=True` / `nohup` / `setsid` or daemon-ized survive and `colab exec` cannot reach them — clean up via `colab shell`.
- Output from background threads (`print`, `sys.stderr.write`) is captured normally. If `logging` output is missing, it was filtered, not lost: Colab kernels pre-install a root logging handler, so `logging.basicConfig(level=...)` is a no-op and the root logger stays at WARNING. Use `logging.basicConfig(level=..., force=True)` (or `logging.getLogger().setLevel(...)`) to see INFO/DEBUG records.

### Interactive Shell Sessions

```bash
colab shell
colab shell --background
colab shell list
colab shell attach 1 --no-wait
colab shell attach 1 --tail 40
colab shell attach 1
colab shell send 1 --data 'ls -la\n'
colab shell send 1 --signal INT
```

- Use `colab shell` for a foreground interactive terminal on the latest runtime (or add `--endpoint <endpoint>` when the target matters).
- Use `colab shell --background` when the caller cannot block on an interactive TTY; it prints a shell ID and exits while the shell keeps running on the runtime.
- Multiple shell sessions on the same runtime run in parallel and are independent — opening a new shell does not disturb existing ones, and each keeps its own history. A runtime takes up to 50 shells, of which 9 can be attached (streaming) at a time; `--no-wait`, `--tail` and `send` do not count.
- Shells run in tmux on the runtime. They survive network drops, sleep and daemon restarts, and an attached shell resumes by itself.
- The first shell command on a runtime takes several seconds to connect. If it reports HTTP 429, an earlier connection has not been released yet; the command keeps retrying for about 3 minutes, so let it run. If it still fails, carry on with `colab exec`, which does not use this connection, and try the shell again later.
- Use `colab shell list` to inspect active shell sessions and whether a client is currently attached.
- Use `colab shell attach <id> --no-wait` to print recent output (up to about 1000 lines) and the status, then exit. Use `--tail <n>` to return the last N lines instead (up to 50000). Once the shell has exited, the status includes its exit code.
- Use `colab shell attach <id>` to show recent output and continue streaming live output. If another client is already attached, it will be detached and notified.
- Use `colab shell send <id> --data ...` to inject raw bytes into a detached shell. Escape sequences such as `\\n` and `\\x03` are supported. For simple values, prefer single quotes to avoid bash expanding `$`, `!`, `` ` ``, etc.
- **For complex commands** with nested quotes, `$()`, or `$VAR`, omit `--data` and pipe via stdin (e.g. heredoc) to bypass all local shell escaping. Stdin input is sent raw without escape processing:
  ```bash
  colab shell send 1 <<'EOF'
  export LD_LIBRARY_PATH=$(python -c 'import sysconfig; print(sysconfig.get_config_var("LIBDIR"))'):$LD_LIBRARY_PATH
  EOF
  ```
- Use `colab shell send <id> --signal INT|EOF|TSTP|QUIT` for common control characters. `INT` is Ctrl+C, `EOF` is Ctrl+D, `TSTP` is Ctrl+Z, and `QUIT` maps to Ctrl+\.
- In a foreground shell session, `Ctrl+\` is intercepted locally to detach the CLI without sending the byte to the remote shell.
- Shells that exited stay visible for 5 minutes with their final output and exit code, then disappear.
- If `send` reports that the connection was lost while sending, check the output with `--no-wait` before sending again: the input may have arrived.

### Port Forwarding

```bash
colab port-forward create 7860
colab port-forward create 18080:7860
colab port-forward create 7860 --tls
colab port-forward list
colab port-forward close 1
colab port-forward close --all
```

- Use `colab port-forward create <spec>` where `<spec>` is `REMOTE`, `LOCAL:REMOTE`, or `HOST:LOCAL:REMOTE`.
- Add `--tls` when the local listener needs to serve HTTPS; the CLI uses a cached self-signed certificate.
- Use `--tls` when binding for LAN access, such as `0.0.0.0:7860` or a non-localhost host, and users need browser features that require a secure context. Browsers generally allow microphone/camera capture on `http://localhost`, but block those APIs on plain-HTTP LAN origins like `http://192.168.x.x:7860`; open the forwarded app as `https://<host>:<port>` and accept or trust the self-signed certificate.
- `pf` is a shorter alias for `port-forward`.
- Forwards are HTTP/WebSocket only (L7 reverse proxy through Colab edge infrastructure). Raw TCP protocols (PostgreSQL, Redis, SSH, gRPC) are not supported.
- The forward runs inside the daemon; `create` returns immediately after the local listener is bound.
- Forwards live as long as the daemon. If the runtime is destroyed or the daemon is killed, all forwards are cleared and must be recreated.
- Use `colab port-forward list` to see active forwards with their IDs, bind host, local/remote ports, and proxy URLs.
- Use `colab port-forward close <id>` or `--all` to tear down forwards.
- Typical use cases: Gradio, Streamlit, Flask/FastAPI, TensorBoard, dev servers.

### Runtime Filesystem Transfer

```bash
colab fs upload ./data.csv
colab fs upload ./model.bin --remote-path content/models/model.bin
colab fs download content/results.json
colab fs download content/output.bin --output ./local-output.bin
```

- Use `colab fs` for files moving directly between local disk and the runtime filesystem, usually under `content/...`.
- Transfers up to 500 MiB are handled directly or via chunking.
- If the file is larger than 500 MiB, or the user wants the asset to live in Drive instead of `/content`, switch to `colab drive`.

### Google Drive

```bash
colab drive list
colab drive list <folder-id>
colab drive info <item-id>
colab drive upload ./dataset.zip --parent <folder-id>
colab drive download <file-id> --output ./dataset.zip
colab drive mkdir "checkpoints" --parent <folder-id>
colab drive copy <file-id> --to <folder-id>
colab drive copy <file-id> --to root --name <new-name>
colab drive rename <item-id> <new-name>
colab drive move <item-id> --to <folder-id>
colab drive delete <file-id>
colab drive delete <file-id> --permanent
```

- `colab drive` has its own OAuth session and does not rely on `colab auth login`.
- Drive commands use file IDs and folder IDs, not human-readable names or path strings. If the user only knows a name, list the folder first to find the ID.
- Use `colab drive list shared` to browse files shared with you. `drive move` on an item you don't own falls back to a copy instead of moving.
- `drive copy` defaults to the My Drive root and supports files in Shared Drives when the user has copy permission. Folders cannot be copied through the Drive API.
- `drive move` does not operate within, into, or out of Shared Drives.
- `drive upload` is resumable for large files and can continue after interruption by re-running the same command.
- For large assets, durable storage, or workflows that rely on `drive.mount('/content/drive')`, prefer `colab drive` over `colab fs`.

### Automatic Drive Mounting

```bash
colab drive-mount login                  # One-time: authorize (opens browser)
colab drive-mount                        # Mount Drive on the latest runtime
colab drive-mount --endpoint <endpoint>  # Mount on a specific runtime
colab drive-mount status                 # Check authorization status
```

- Requires `COLAB_DRIVEFS_CLIENT_ID` and `COLAB_DRIVEFS_CLIENT_SECRET` environment variables.
- One-time `login` saves a persistent refresh token. After that, `drive-mount` works without browser interaction on any new runtime.
- Drive is mounted at `/content/drive`. Python code calling `drive.mount('/content/drive')` will detect the existing mount and return immediately.
- Drive mount is lost after `colab runtime restart`; re-run `colab drive-mount` to restore it.
- If `colab drive-mount` warns that credentials lack a scope, files added to Drive after mounting may not show up under `/content/drive`. Run `colab drive-mount login` to re-authorize.
- When the env vars are not set, this command group is hidden and the standard browser-based auth flow is used as fallback.

### Choosing `fs` vs `drive`

- Prefer `colab drive` for large file transfers in either direction (local ↔ Colab); use `colab fs` only for small, quick transfers.
- If `colab fs` speed falls below ~1 MB/s for any file, switch to Drive as intermediary instead of waiting.
- **Drive as intermediary**: Local → Colab: `colab drive upload` locally, then copy from the Drive mount to the target on the runtime (mount Drive first if needed). Colab → Local: copy the file to the Drive mount on the runtime, then `colab drive download <file-id>` locally.
- Use `colab drive-mount` when the user wants to access Drive files from the runtime without browser auth prompts.
- If the user wants a file visible inside Colab after mounting Drive, upload it with `colab drive` rather than forcing it into `/content`.

## Kaggle Mode

When `COLAB_KAGGLE_URL` is set, `colab` drives a running Kaggle notebook session instead of Colab. The URL comes from the Kaggle editor's Run → Kaggle Jupyter Server (any of the URLs shown works). It embeds an access token; never print or share it.

- Supported: `exec` (foreground only), `fs upload/download` (≤ 20 MiB), `port-forward create` (foreground), `runtime list/resources/restart`. Every other command, `--endpoint`, and `exec --background` exits with an error.
- Skip the Colab preconditions (`auth status`, `runtime create`); run `exec` directly.
- For larger files, publish them locally with `kaggle datasets create/version`, then mount them in the session with `colab exec "import kagglehub; print(kagglehub.dataset_download('<owner>/<slug>'))"`.
- The CLI creates `content` and `tmp` symlinks under `/kaggle/working`; they appear in the notebook's output.
- If the CLI reports the session is unreachable, ask the user to restart the session in the Kaggle editor and provide a fresh URL.
- Unset `COLAB_KAGGLE_URL` to return to Colab.

## Troubleshooting

- `412` or `503` during `runtime create` usually means Colab-side quota, capacity, or assignment pressure rather than a local transport bug.
- Colab auth state is stored at `~/.config/colab-cli/auth.json`.
- Runtime state is stored at `~/.config/colab-cli/servers.json`.
- Drive auth state is stored at `~/.config/colab-cli/drive-auth.json`.
- Resumable Drive upload state is stored under `~/.config/colab-cli/drive-uploads/`.
- Image outputs from `exec` are saved under `~/.config/colab-cli/outputs/<serverId>/`.
- Execution history (background and foreground) is stored under `~/.config/colab-cli/exec-logs-<server-id>/`.
- If `colab shell send` reports that the shell was not found or is closed, the shell has exited; run `colab shell list` to confirm the current shell IDs.
- `colab shell attach --tail <n>` counts lines, not bytes. Progress bars (pip, `tqdm`, `hf download`, etc.) collapse to their final visible state in the snapshot, so it is safe to parse as plain text.
- If a Drive command fails because the input looks like a filename instead of an ID, run `colab drive list` first and use the actual file or folder ID.
- If `input()` prompts are not appearing or return empty, check that stdin is a TTY. In non-TTY mode (piped input, CI), prompts are skipped and empty strings are returned.
- If Ctrl+C does not interrupt a long-running kernel execution, press Ctrl+C a second time to force-exit the CLI process.
- If a script needs to capture command output (IDs, endpoints, paths), always use `--json`. Without it, all human-readable output goes to stderr via the spinner and `$(...)` will capture nothing.
- Drive quota or OAuth client issues can be addressed by setting `COLAB_DRIVE_CLIENT_ID` and `COLAB_DRIVE_CLIENT_SECRET`, then re-running a Drive command to re-authorize.
- For exact flag syntax or new subcommands, re-check `colab --help` or the relevant subcommand help instead of guessing.

## Response Style

- State which runtime endpoint you are acting on when multiple runtimes exist.
- State clearly whether the target is the runtime filesystem (`/content`) or Google Drive.
