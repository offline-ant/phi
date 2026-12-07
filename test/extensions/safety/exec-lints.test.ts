import assert from "node:assert/strict";
import test from "node:test";
import execLints from "../../../extensions/safety/exec-lints.ts";

type Result = { block?: boolean; reason?: string } | undefined;
type Handler = (event: unknown) => Promise<Result>;

function lints(): Handler {
  const handlers = new Map<string, Handler>();
  execLints({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: () => undefined,
  } as unknown as Parameters<typeof execLints>[0]);
  return handlers.get("tool_call")!;
}

test("execution lints inspect neutral panel commands and text, not keys", async () => {
  const handle = lints();
  assert.equal((await handle({ toolName: "panel_start", input: { name: "test", command: "git restore src" } }))?.block, true);
  assert.equal((await handle({ toolName: "panel_send", input: { name: "test", text: "git restore src" } }))?.block, true);
  assert.equal(await handle({ toolName: "panel_send", input: { name: "test", keys: ["ctrl+c"] } }), undefined);
});

test("ephemeral and print-mode Pi launches are always blocked with orchestration recovery guidance", async () => {
  const handle = lints();
  for (const toolName of ["bash", "panel_start", "panel_send"]) {
    for (const command of ["pi --no-session", "pi -p 'implement the plan'", "pi --print 'review'"]) {
      const input = toolName === "panel_send" ? { name: "p", text: command } : { name: "p", command };
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await handle({ toolName, input });
        assert.equal(result?.block, true, `${toolName}: ${command}`);
        assert.match(result!.reason!, /not allowed/);
        assert.match(result!.reason!, /Use `do` for agent work/);
        assert.match(result!.reason!, /`ask`/);
        assert.match(result!.reason!, /orchestration.*fail|spawn.*denied/i);
        assert.deepEqual(input, toolName === "panel_send" ? { name: "p", text: command } : { name: "p", command });
      }
    }
  }
});

test("Pi launch guards inspect wrapped and nested shell commands regardless of length", async () => {
  const handle = lints();
  for (const command of [
    "/opt/bin/pi --no-session --model example/model",
    "cd project && pi --print 'review' > result.log 2>&1 &",
    "env FOO=1 nice -n 5 nohup setsid timeout 21600 pi -p 'implement'",
    "command -- pi --no-session",
    "exec /opt/bin/pi --print 'review'",
    "timeout 300 bash -c 'pi -p review'",
    "nohup setsid bash -c \"timeout 43200 pi -p --no-session 'implement' > log 2>&1\" &",
    "env FOO=1 sh -ec 'pi --no-session'",
    "/bin/bash -lc \"bash -c 'pi --print review'\"",
    "for track in one two; do pi -p \"$track\"; done",
    `echo setup; ${" ".repeat(120)}pi --print review`,
    "pi --no-session".padEnd(120),
  ]) {
    assert.equal((await handle({ toolName: "bash", input: { command } }))?.block, true, command);
  }
});

test("Pi launch guards do not treat ordinary text or other executables as forbidden launches", async () => {
  const handle = lints();
  for (const command of [
    "pi --version",
    "pi --help",
    "pi --session-id saved-task",
    "pi --mode rpc",
    "pi 'explain --no-session and -p/--print'",
    "pi -- '--no-session'",
    "echo pi --no-session -p --print",
    "printf '%s' 'pi -p review'",
    "rg -- '--no-session' src",
    "other-command -p --print --no-session",
    "pi-other --print",
    "bash script.sh pi -p",
    "bash -c 'echo pi --print'",
  ]) {
    assert.equal(await handle({ toolName: "bash", input: { command } }), undefined, command);
  }
});

test("git guards parse local commands, so quoted text, remote commands and read-only forms pass", async () => {
  const handle = lints();
  const bash = (command: string) => handle({ toolName: "bash", input: { command } });
  for (const command of [
    "git restore src",
    "cd repo && git -C sub -c core.x=1 restore --staged --worktree f",
    "git restore -SW f",
    "sudo git checkout -- f",
    "timeout 30 bash -c 'git stash push -q'",
    `echo setup; ${" ".repeat(120)}git stash`,
  ]) {
    assert.equal((await bash(command))?.block, true, command);
  }
  for (const command of [
    "git stash list | head -1",
    "git -C repo stash show -p",
    "git restore --staged f",
    "git restore -S f",
    "git commit -m 'no git checkout or git restore here'",
    "rg -n 'git stash' src",
    "echo git checkout main",
    "ssh host 'git checkout main'",
    "git log --oneline -- checkout.ts",
    // Heredoc bodies are file contents, not commands.
    "cat > notes.md <<'EOF'\ngit checkout main\nthis checkout's source\nEOF\ncat notes.md",
  ]) {
    assert.equal(await bash(command), undefined, command);
  }
});

test("a blocked checkout or stash passes when retried later, for example after the user approved it", async () => {
  const handle = lints();
  const bash = (command: string) => handle({ toolName: "bash", input: { command } });
  for (const command of ["git checkout -- f", "git stash"]) {
    const blocked = await bash(command);
    assert.equal(blocked?.block, true, command);
    assert.match(blocked!.reason!, /Ask the user for permission, then retry the exact same command/);
  }
  assert.equal(await bash("git checkout -- f"), undefined);
  assert.equal(await bash("git stash"), undefined);
  assert.equal((await bash("git checkout -- g"))?.block, true);
  // git restore stays blocked.
  assert.equal((await bash("git restore f"))?.block, true);
  assert.equal((await bash("git restore f"))?.block, true);
});

test("bash permits file creation and editing on every call", async () => {
  const commands = [
    "cd src && python3 -c \"import pathlib; p=pathlib.Path('a.py'); p.write_text(p.read_text().replace('a','b'))\"",
    "uv run --no-project python -I - <<'EOF'\nimport re\ns=open('a').read()\nopen('a','w').write(re.sub('a','b',s))\nEOF",
    "sed -i s/a/b/ a.py",
    "sed -Ei.bak s/a/b/ a.py",
    "sed --in-place s/a/b/ a.py",
    "perl -pi -e s/a/b/ a.py",
    "cat > a.py <<'EOF'\nprint(1)\nEOF",
    "cat <<EOF >> notes.md\nline\nEOF",
    "tee a.py <<EOF\nprint(1)\nEOF",
  ];
  for (const command of commands) {
    const handle = lints();
    const event = { toolName: "bash", input: { command } };
    assert.equal(await handle(event), undefined, command);
    assert.equal(await handle(event), undefined, command);
  }
  assert.equal(await lints()({ toolName: "panel_send", input: { name: "p", text: "sed -i s/a/b/ a.py" } }), undefined);
});

test("sleeping to wait is blocked in favor of the wait tool, short pauses and remote or panel commands are not", async () => {
  const handle = lints();
  const bash = (command: string) => handle({ toolName: "bash", input: { command } });
  for (const command of [
    "sleep 600; awk '/^(pass|FAIL)/' /tmp/mac-baseline.log; tail -2 /tmp/mac-baseline.log",
    "sleep 5m",
    "cd x && /bin/sleep 6 && cat log",
    "sleep 3 3",
    "sleep $DELAY",
    "while ! curl -s localhost:8080; do sleep 1; done",
    "until test -f done; do sleep 0.5; done",
    "for i in 1 2 3; do sleep 1; cat log; done",
    // Local shell scripts are checked like the command itself.
    "timeout 300 bash -c 'while [ ! -s /tmp/x ]; do sleep 5; done'; cat /tmp/x",
    "env FOO=1 nice -n 5 sh -ec 'sleep 30'",
    "/bin/bash -lc \"bash -c 'sleep 10'\"",
    "while true; do bash -c 'sleep 1'; done",
    `echo setup; ${" ".repeat(120)}sleep 60`,
    "cat > a.txt <<'EOF'\ntext\nEOF\nsleep 60",
  ]) {
    const result = await bash(command);
    assert.equal(result?.block, true, command);
    assert.match(result!.reason!, /Use the `wait` tool/);
  }
  assert.equal((await handle({ toolName: "panel_send", input: { name: "p", text: "sleep 60" } }))?.block, true);
  for (const command of [
    "sleep 1; echo ok",
    "sleep 0.2",
    "sleep 5",
    "sleep 5.9s",
    "ssh host 'sleep 30; uptime'",
    "for f in *.ts; do echo $f; done; sleep 1",
    "echo sleep 600",
    "ssh host 'while true; do sleep 5; done'",
    "bash -c 'sleep 1; echo ok'",
    "bash script.sh sleep 600",
    "ssh host bash -c 'sleep 30'",
    "cat > poll.sh <<'EOF'\nwhile true; do sleep 60; done\nEOF\nchmod +x poll.sh",
  ]) {
    assert.equal(await bash(command), undefined, command);
  }
  assert.equal(await handle({ toolName: "panel_start", input: { name: "p", command: "while true; do date; sleep 60; done" } }), undefined);
});
