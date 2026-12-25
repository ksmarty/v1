// session-resume: run a long command detached and wake the same conversation
// with its result when it finishes. The command runs under a sidecar runner
// script (not as a child of the agent runtime), while a pi-durable background
// task owns waiting, timeout fallback, and the single follow-up submission.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const EXTENSION_NAME = "session-resume";
const TOOL_NAME = "resume_command";
const TASK_NAME = "session-resume.command";
const TASK_VERSION = 1;

const POLL_MS = 1000;
const START_GRACE_MS = 8000;
const TIMEOUT_GRACE_MS = 20000;
const DEFAULT_TIMEOUT_SECONDS = 3600;
const MAX_TIMEOUT_SECONDS = 86400;
const DEFAULT_MAX_OUTPUT_CHARS = 12000;
const MAX_MAX_OUTPUT_CHARS = 60000;
const MAX_COMMAND_CHARS = 100000;
const CAPTURE_BYTES = 512 * 1024;

// ---------------------------------------------------------------------------
// Paths and small filesystem helpers
// ---------------------------------------------------------------------------

function jobsRoot() {
  const custom = process.env.SESSION_RESUME_DIR?.trim();
  if (custom) return resolve(custom);
  return join(homedir(), ".local", "state", "v1", "session-resume", "jobs");
}

function jobDirFor(jobId) {
  return join(jobsRoot(), jobId);
}

function runnerPath() {
  return join(jobsRoot(), "runner.mjs");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function atomicWrite(path, data, mode = 0o600) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, path);
}

function writeIfChanged(path, data, mode = 0o600) {
  try {
    if (readFileSync(path, "utf8") === data) return;
  } catch {
    // missing file; write it
  }
  atomicWrite(path, data, mode);
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function signalGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // not a group leader or already gone
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

// ---------------------------------------------------------------------------
// Runner script
// ---------------------------------------------------------------------------

// Serialized with toString() so there is only one copy of the logic and no
// escaping problem embedding it into the written runner.mjs file.
async function sessionResumeRunnerMain() {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { spawn } = await import("node:child_process");

  const jobDir = process.argv[2];
  if (!jobDir) process.exit(2);

  const cfgPath = path.join(jobDir, "config.json");
  const statusPath = path.join(jobDir, "status.json");
  const pidPath = path.join(jobDir, "pid.json");
  const lockPath = path.join(jobDir, "runner.lock");
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");

  let lockFd;
  let child = null;
  let finished = false;
  let timedOut = false;
  let startedAt = Date.now();
  let startedIso = new Date(startedAt).toISOString();
  let timer;
  let hardKillTimer;

  function writeAtomic(target, text) {
    const tmp = target + ".tmp-" + process.pid + "-" + Date.now();
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  function writeStatus(status) {
    writeAtomic(statusPath, JSON.stringify(status, null, 2));
  }

  function terminateChild(signal) {
    if (!child || !child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // group already gone
    }
    try {
      process.kill(child.pid, signal);
    } catch {
      // child already gone
    }
  }

  try {
    try {
      lockFd = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
      // Another runner already owns this job. Its pid file is authoritative.
      if (error && error.code === "EEXIST") process.exit(0);
      throw error;
    }

    startedAt = Date.now();
    startedIso = new Date(startedAt).toISOString();
    fs.writeFileSync(pidPath, JSON.stringify({ pid: process.pid, startedAt: startedIso }), { mode: 0o600 });

    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch (error) {
      writeStatus({
        jobId: path.basename(jobDir),
        exitCode: null,
        signal: null,
        timedOut: false,
        error: "cannot read job config: " + (error instanceof Error ? error.message : String(error)),
        startedAt: startedIso,
        endedAt: new Date().toISOString(),
        durationMs: 0,
        stdoutBytes: 0,
        stdoutDroppedBytes: 0,
        stderrBytes: 0,
        stderrDroppedBytes: 0,
      });
      process.exit(1);
    }

    const captureBytes = Number.isInteger(cfg.captureBytes) && cfg.captureBytes > 0
      ? Math.min(cfg.captureBytes, 4 * 1024 * 1024)
      : 512 * 1024;

    function makeSink(stream) {
      const chunks = [];
      let kept = 0;
      let total = 0;
      let dropped = 0;
      stream.on("data", (chunk) => {
        total += chunk.length;
        chunks.push(chunk);
        kept += chunk.length;
        while (kept > captureBytes && chunks.length > 0) {
          const excess = kept - captureBytes;
          const head = chunks[0];
          if (head.length <= excess) {
            chunks.shift();
            kept -= head.length;
            dropped += head.length;
          } else {
            chunks[0] = head.subarray(excess);
            kept -= excess;
            dropped += excess;
          }
        }
      });
      stream.on("error", () => {});
      return () => ({ buffer: Buffer.concat(chunks, kept), total, dropped });
    }

    function finish(extra) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(hardKillTimer);
      let out = { buffer: Buffer.alloc(0), total: 0, dropped: 0 };
      let err = { buffer: Buffer.alloc(0), total: 0, dropped: 0 };
      try {
        if (sinks) {
          out = sinks.out();
          err = sinks.err();
        }
        fs.writeFileSync(stdoutPath, out.buffer, { mode: 0o600 });
        fs.writeFileSync(stderrPath, err.buffer, { mode: 0o600 });
        const endedAt = Date.now();
        writeStatus({
          jobId: cfg.jobId,
          exitCode: extra.exitCode ?? null,
          signal: extra.signal ?? null,
          timedOut,
          error: extra.error ?? null,
          startedAt: startedIso,
          endedAt: new Date(endedAt).toISOString(),
          durationMs: Math.max(0, endedAt - startedAt),
          stdoutBytes: out.total,
          stdoutDroppedBytes: out.dropped,
          stderrBytes: err.total,
          stderrDroppedBytes: err.dropped,
        });
      } catch (error) {
        try {
          writeStatus({
            jobId: cfg.jobId,
            exitCode: extra.exitCode ?? null,
            signal: extra.signal ?? null,
            timedOut,
            error: "cannot write job result: " + (error instanceof Error ? error.message : String(error)),
            startedAt: startedIso,
            endedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - startedAt),
            stdoutBytes: out.total,
            stdoutDroppedBytes: out.dropped,
            stderrBytes: err.total,
            stderrDroppedBytes: err.dropped,
          });
        } catch {
          // nothing left to persist
        }
      }
    }

    let sinks;
    try {
      child = spawn(cfg.command, {
        cwd: cfg.cwd,
        shell: typeof cfg.shell === "string" && cfg.shell ? cfg.shell : true,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, SESSION_RESUME_JOB_ID: cfg.jobId },
      });
    } catch (error) {
      finish({
        exitCode: null,
        signal: null,
        error: "cannot start command: " + (error instanceof Error ? error.message : String(error)),
      });
      process.exit(1);
    }

    try {
      fs.writeFileSync(
        pidPath,
        JSON.stringify({ pid: process.pid, childPid: child.pid ?? null, startedAt: startedIso }),
        { mode: 0o600 },
      );
    } catch {
      // pid file is advisory; the task also holds the runner pid
    }

    sinks = {
      out: makeSink(child.stdout),
      err: makeSink(child.stderr),
    };

    child.on("error", (error) => {
      finish({
        exitCode: null,
        signal: null,
        error: "command failed to start: " + (error instanceof Error ? error.message : String(error)),
      });
    });
    child.on("close", (code, signal) => {
      finish({ exitCode: code, signal: signal ?? null });
    });

    const timeoutMs = Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : 3600000;
    timer = setTimeout(() => {
      timedOut = true;
      terminateChild("SIGTERM");
      hardKillTimer = setTimeout(() => {
        terminateChild("SIGKILL");
      }, 5000);
    }, timeoutMs);

    const onSignal = () => {
      terminateChild("SIGTERM");
      hardKillTimer = setTimeout(() => {
        terminateChild("SIGKILL");
        process.exit(143);
      }, 3000);
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  } catch (error) {
    try {
      writeStatus({
        jobId: path.basename(jobDir),
        exitCode: null,
        signal: null,
        timedOut,
        error: "runner failed: " + (error instanceof Error ? error.message : String(error)),
        startedAt: startedIso,
        endedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - startedAt),
        stdoutBytes: 0,
        stdoutDroppedBytes: 0,
        stderrBytes: 0,
        stderrDroppedBytes: 0,
      });
    } catch {
      // leave the lock for the task's stale-launch detection
    }
    process.exit(1);
  } finally {
    if (lockFd !== undefined) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // closed at exit anyway
      }
    }
  }
}

function runnerSource() {
  return `// Generated by the session-resume v1 extension. Edits are overwritten.\n(${sessionResumeRunnerMain.toString()})();\n`;
}

function ensureRunner() {
  const root = jobsRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeIfChanged(runnerPath(), runnerSource(), 0o700);
}

// ---------------------------------------------------------------------------
// Task-side job observation and delivery
// ---------------------------------------------------------------------------

function killJobProcesses(dir) {
  const info = readJson(join(dir, "pid.json"));
  if (info) {
    if (Number.isInteger(info.childPid)) signalGroup(info.childPid, "SIGTERM");
    if (Number.isInteger(info.pid)) signalGroup(info.pid, "SIGTERM");
  }
}

function readTail(path, maxChars) {
  try {
    const st = statSync(path);
    if (st.size === 0) return { text: "", truncated: false, bytes: 0 };
    // A UTF-8 char is at most 4 bytes; read extra so slicing by chars keeps the
    // last maxChars characters cleanly.
    const bytesWanted = Math.min(st.size, Math.max(maxChars * 4 + 64, 4096));
    const buf = Buffer.alloc(bytesWanted);
    const fd = openSync(path, "r");
    let offset = 0;
    try {
      offset = st.size - bytesWanted;
      readSync(fd, buf, 0, bytesWanted, offset);
    } finally {
      closeSync(fd);
    }
    let text = buf.toString("utf8");
    if (offset > 0) text = text.replace(/^\uFFFD+/, "");
    let truncated = offset > 0;
    if (text.length > maxChars) {
      text = text.slice(-maxChars);
      truncated = true;
    }
    return { text, truncated, bytes: st.size };
  } catch {
    return { text: "", truncated: false, bytes: 0 };
  }
}

function clipText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + "\n...[command clipped]";
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms < 1000) return `${ms} ms`;
  const totalSeconds = Math.round(ms / 100) / 10;
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m`;
}

function outputSection(title, tail, droppedBytes) {
  const lines = [];
  if (tail.text) {
    lines.push(`${title}:`);
    lines.push(tail.text.replace(/\s+$/, ""));
    if (tail.truncated || droppedBytes > 0) {
      lines.push(`[${title.toLowerCase()} truncated${droppedBytes > 0 ? `; ${droppedBytes} earlier bytes omitted` : ""}]`);
    }
  } else if (droppedBytes > 0) {
    lines.push(`${title}: [${droppedBytes} bytes omitted]`);
  } else {
    lines.push(`${title}: (empty)`);
  }
  return lines;
}

function buildResumeMessage(cp, status) {
  const outTail = readTail(join(cp.jobDir, "stdout.log"), cp.maxOutputChars);
  const errTail = readTail(join(cp.jobDir, "stderr.log"), cp.maxOutputChars);
  const lines = [
    `[session-resume] Background command finished — job ${cp.jobId}${cp.label ? ` (${clipText(cp.label, 120)})` : ""}.`,
    `Command: ${clipText(cp.command, 2000)}`,
    `Working directory: ${cp.cwd}`,
    `Duration: ${formatDuration(status.durationMs)}${cp.timeoutSeconds ? ` (timeout ${cp.timeoutSeconds}s)` : ""}`,
  ];
  if (status.error) {
    lines.push(`Error: ${status.error}`);
  } else if (status.timedOut) {
    lines.push(`Timed out after ${cp.timeoutSeconds}s (killed). Exit code: ${status.exitCode ?? "none"}${status.signal ? ` · signal ${status.signal}` : ""}`);
  } else {
    lines.push(`Exit code: ${status.exitCode ?? "none"}${status.signal ? ` · signal ${status.signal}` : ""}`);
  }
  lines.push(...outputSection("STDOUT", outTail, status.stdoutDroppedBytes ?? 0));
  lines.push(...outputSection("STDERR", errTail, status.stderrDroppedBytes ?? 0));
  lines.push(
    `Instruction: ${cp.prompt || "Use the result above and continue the task this command was started for."}`,
  );
  return lines.join("\n");
}

async function deliverResult(cp, status, runtime, context) {
  const message = buildResumeMessage(cp, status);
  let delivered = false;
  let submissionId;
  let deliveryError;
  if (cp.conversationId) {
    const conversation = await runtime.conversation(cp.conversationId, context);
    if (conversation) {
      try {
        const submission = await conversation.submit(
          {
            type: "input",
            content: message,
            whenBusy: "followUp",
            requestId: `session-resume:${cp.jobId}`,
          },
          context,
        );
        delivered = true;
        submissionId = submission?.id;
      } catch (error) {
        deliveryError = error instanceof Error ? error.message : String(error);
      }
    } else {
      deliveryError = `conversation ${cp.conversationId} no longer exists`;
    }
  } else {
    deliveryError = "task has no conversationId";
  }

  const result = {
    jobId: cp.jobId,
    delivered,
    submissionId: submissionId ?? null,
    deliveryError: deliveryError ?? null,
    exitCode: status.exitCode ?? null,
    signal: status.signal ?? null,
    timedOut: Boolean(status.timedOut),
    error: status.error ?? null,
    durationMs: status.durationMs ?? null,
  };

  await runtime.commit(
    async () => ({ status: "terminal", outcome: { status: "completed", result } }),
    context,
  );
}

function syntheticFailure(jobId, message) {
  return {
    jobId,
    exitCode: null,
    signal: null,
    timedOut: false,
    error: message,
    startedAt: null,
    endedAt: new Date().toISOString(),
    durationMs: 0,
    stdoutBytes: 0,
    stdoutDroppedBytes: 0,
    stderrBytes: 0,
    stderrDroppedBytes: 0,
  };
}

const sessionResumeTask = {
  definition: {
    name: TASK_NAME,
    version: TASK_VERSION,
    initial(input) {
      return { phase: "run", ...input, launchedAt: null, runnerPid: null };
    },
    phases: {
      run: async (task, runtime, context) => {
        const cp = task.state.checkpoint;
        const dir = cp.jobDir;
        const statusPath = join(dir, "status.json");
        const pidPath = join(dir, "pid.json");
        const lockPath = join(dir, "runner.lock");
        const configPath = join(dir, "config.json");

        // Deliver an already-finished result before doing anything that could
        // launch a second copy.
        let status = readJson(statusPath);
        if (status) {
          await deliverResult(cp, status, runtime, context);
          return;
        }

        mkdirSync(dir, { recursive: true, mode: 0o700 });
        ensureRunner();
        if (!existsSync(configPath)) {
          atomicWrite(
            configPath,
            JSON.stringify(
              {
                jobId: cp.jobId,
                command: cp.command,
                cwd: cp.cwd,
                label: cp.label || "",
                timeoutMs: cp.timeoutSeconds * 1000,
                captureBytes: CAPTURE_BYTES,
              },
              null,
              2,
            ),
          );
        }

        status = readJson(statusPath);
        if (status) {
          await deliverResult(cp, status, runtime, context);
          return;
        }

        let launchedAt = cp.launchedAt;
        let runnerPid = cp.runnerPid;
        const existingPidInfo = readJson(pidPath);
        const lockExists = existsSync(lockPath);

        if (!launchedAt && !existingPidInfo && !lockExists) {
          const child = spawn(process.execPath, [runnerPath(), dir], {
            detached: true,
            stdio: "ignore",
            env: { ...process.env, SESSION_RESUME_JOB_ID: cp.jobId },
          });
          child.unref();
          launchedAt = Date.now();
          runnerPid = child.pid ?? null;
          await runtime.commit(
            async (tx, current) => ({
              status: "running",
              checkpoint: {
                ...current.state.checkpoint,
                launchedAt,
                runnerPid,
              },
            }),
            context,
          );
        } else if (!launchedAt) {
          // A previous invocation spawned the runner and stopped before its
          // checkpoint commit landed. The runner's lock/pid files prove it
          // exists; record that fact so this invocation does not spawn again.
          launchedAt = Date.now();
          runnerPid = existingPidInfo?.pid ?? null;
          await runtime.commit(
            async (tx, current) => ({
              status: "running",
              checkpoint: {
                ...current.state.checkpoint,
                launchedAt,
                runnerPid,
              },
            }),
            context,
          );
        }

        const hardDeadline = launchedAt + cp.timeoutSeconds * 1000 + TIMEOUT_GRACE_MS;

        for (;;) {
          status = readJson(statusPath);
          if (status) {
            await deliverResult(cp, status, runtime, context);
            return;
          }

          const pidInfo = readJson(pidPath);
          const lockNow = existsSync(lockPath);
          const wallNow = Date.now();

          if (pidInfo && Number.isInteger(pidInfo.pid) && !isAlive(pidInfo.pid)) {
            // The supervisor is gone. Give an atomic status write a moment,
            // then make sure no child outlives the failed runner.
            killJobProcesses(dir);
            await sleep(200);
            status = readJson(statusPath);
            if (!status) {
              status = syntheticFailure(cp.jobId, "runner exited without recording a result");
            }
            await deliverResult(cp, status, runtime, context);
            return;
          }

          if (!pidInfo && wallNow - launchedAt > START_GRACE_MS) {
            killJobProcesses(dir);
            const failure = syntheticFailure(cp.jobId, "runner did not start within 8 seconds");
            await deliverResult(cp, failure, runtime, context);
            return;
          }

          if (wallNow > hardDeadline) {
            killJobProcesses(dir);
            const failure = syntheticFailure(
              cp.jobId,
              `runner did not report a result within ${cp.timeoutSeconds}s + ${Math.round(TIMEOUT_GRACE_MS / 1000)}s grace`,
            );
            failure.timedOut = true;
            await deliverResult(cp, failure, runtime, context);
            return;
          }

          await runtime.sleep(runtime.now() + POLL_MS, context);
        }
      },
    },
    async abort(task, runtime, context) {
      const cp = task.state.checkpoint;
      if (!cp?.jobDir) return;
      killJobProcesses(cp.jobDir);
      await sleep(250);
      const info = readJson(join(cp.jobDir, "pid.json"));
      if (info) {
        if (Number.isInteger(info.childPid)) signalGroup(info.childPid, "SIGKILL");
        if (Number.isInteger(info.pid)) signalGroup(info.pid, "SIGKILL");
      }
    },
  },
};

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

const TOOL_DESCRIPTION =
  "Run a shell command in the background and automatically resume this session with its output when it finishes. " +
  "Use for long-running work such as a GitHub Actions workflow, a CI job, a build, a test suite, or any remote command " +
  "that must be watched to completion. Returns immediately with a job id; do not poll for the result — the result " +
  "arrives as a follow-up message with stdout, stderr, exit code, and duration. If the command finishes after the " +
  "conversation goes idle, it wakes the conversation automatically. The command runs under a shell in the chosen " +
  "working directory, with stdin at /dev/null; the timeout kills the whole process group.";

const TOOL_PARAMETERS = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description:
        "Shell command to run (passed to sh via shell:true). For GitHub Actions, e.g. `gh run watch <run-id> --exit-status` " +
        "or `gh workflow run deploy.yml && gh run watch ...`.",
    },
    label: {
      type: "string",
      description: "Short human-readable label for the job, shown in notifications (default: the command).",
    },
    cwd: {
      type: "string",
      description: "Working directory, absolute or relative to the current session cwd (default: session cwd).",
    },
    timeoutSeconds: {
      type: "integer",
      minimum: 1,
      maximum: MAX_TIMEOUT_SECONDS,
      description: `Kill the command's process group after this many seconds (default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}).`,
    },
    maxOutputChars: {
      type: "integer",
      minimum: 200,
      maximum: MAX_MAX_OUTPUT_CHARS,
      description: `Approximate character budget for each of stdout and stderr in the resume message (default ${DEFAULT_MAX_OUTPUT_CHARS}). Output files keep the last ~512 KiB regardless.`,
    },
    prompt: {
      type: "string",
      description:
        "Instruction included in the follow-up message for the resumed agent, e.g. 'Inspect the failed job and fix the test.' " +
        "Defaults to a generic instruction to continue the task the command was started for.",
    },
  },
  required: ["command"],
  additionalProperties: false,
};

function toolText(text, isError = false) {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function validateToolArgs(args) {
  const raw = args && typeof args === "object" ? args : {};
  if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
    return { error: "command must be a non-empty string" };
  }
  const command = raw.command.trim();
  if (command.length > MAX_COMMAND_CHARS) {
    return { error: `command is too long (${command.length} chars, max ${MAX_COMMAND_CHARS})` };
  }

  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  if (raw.timeoutSeconds !== undefined) {
    if (!Number.isInteger(raw.timeoutSeconds)) {
      return { error: "timeoutSeconds must be an integer" };
    }
    if (raw.timeoutSeconds < 1 || raw.timeoutSeconds > MAX_TIMEOUT_SECONDS) {
      return { error: `timeoutSeconds must be between 1 and ${MAX_TIMEOUT_SECONDS}` };
    }
    timeoutSeconds = raw.timeoutSeconds;
  }

  let maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS;
  if (raw.maxOutputChars !== undefined) {
    if (!Number.isInteger(raw.maxOutputChars)) {
      return { error: "maxOutputChars must be an integer" };
    }
    if (raw.maxOutputChars < 200 || raw.maxOutputChars > MAX_MAX_OUTPUT_CHARS) {
      return { error: `maxOutputChars must be between 200 and ${MAX_MAX_OUTPUT_CHARS}` };
    }
    maxOutputChars = raw.maxOutputChars;
  }

  let label;
  if (raw.label !== undefined) {
    if (typeof raw.label !== "string") return { error: "label must be a string" };
    label = raw.label.trim().slice(0, 200);
  }
  if (!label) {
    const firstLine = command.split(/\r?\n/)[0]?.trim() || "command";
    label = clipText(firstLine, 80);
  }

  let prompt;
  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== "string") return { error: "prompt must be a string" };
    if (raw.prompt.length > 8000) return { error: "prompt is too long (max 8000 chars)" };
    prompt = raw.prompt.trim();
  }

  let rawCwd = ".";
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string") return { error: "cwd must be a string" };
    if (raw.cwd.trim()) rawCwd = raw.cwd.trim();
  }

  return { ok: true, command, timeoutSeconds, maxOutputChars, label, prompt, rawCwd };
}

function resolveCwd(rawCwd, api) {
  const base = api?.env?.cwd || process.cwd();
  const cwd = resolve(base, rawCwd);
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    return { error: `working directory does not exist: ${cwd}` };
  }
  if (!stat.isDirectory()) return { error: `working directory is not a directory: ${cwd}` };
  return { cwd };
}

function newJobId() {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(16).slice(2, 10);
  return `resume-${stamp}-${rand}`;
}

function createResumeCommandTool(pi) {
  return pi.defineTool({
    name: TOOL_NAME,
    display: {
      title: "Resume after command",
      icon: "refresh",
      summary: "resume_command {label} ({timeoutSeconds}s timeout)",
    },
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    replay: "unsafe",
    outputLimits: { maxChars: 4000, maxLines: 40, keep: "head" },
    execute: async (args, api, context) => {
      const checked = validateToolArgs(args);
      if (checked.error) return toolText(checked.error, true);
      const { command, timeoutSeconds, maxOutputChars, label, prompt, rawCwd } = checked;

      if (!api || typeof api.createTask !== "function") {
        return toolText("this host does not expose durable task creation to tools", true);
      }
      const conversationId = api.conversationId;
      if (!conversationId) {
        return toolText("no conversation is attached to this tool call", true);
      }
      const cwdResult = resolveCwd(rawCwd, api);
      if (cwdResult.error) return toolText(cwdResult.error, true);

      const jobId = newJobId();
      const jobDir = jobDirFor(jobId);
      const input = {
        jobId,
        jobDir,
        command,
        cwd: cwdResult.cwd,
        label,
        prompt: prompt || null,
        timeoutSeconds,
        maxOutputChars,
        conversationId,
      };

      let taskId;
      try {
        taskId = await api.createTask(
          sessionResumeTask,
          input,
          { ownership: { kind: "conversation" }, conversationId, background: true },
          context,
        );
      } catch (error) {
        return toolText(
          `could not start background command: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }

      const text = [
        `Started background command — job ${jobId}${label ? ` (${label})` : ""}.`,
        `It is running detached and will time out after ${timeoutSeconds}s.`,
        "The session will resume automatically with its stdout, stderr, and exit status when it finishes.",
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        details: {
          jobId,
          taskId: taskId ?? null,
          conversationId,
          cwd: cwdResult.cwd,
          timeoutSeconds,
          label,
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

export default function sessionResumeExtension(pi) {
  const tool = createResumeCommandTool(pi);

  return {
    name: EXTENSION_NAME,
    tools: [tool],
    sections: [
      pi.section("session-resume", () => {
        return (
          "## Background command resumption\n\n" +
          "When a command will take longer than a normal turn — CI, a GitHub Actions workflow, a long build, " +
          "a remote job — call `resume_command` with the shell command instead of waiting synchronously. " +
          "The call returns a job id immediately and the conversation will be resumed automatically with the " +
          "command's stdout, stderr, and exit status when it finishes. Do not poll for the result."
        );
      }),
    ],
    tasks: [sessionResumeTask],
  };
}