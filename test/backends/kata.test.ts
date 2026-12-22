import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "../../src/backends/lock.js";
import { describe, it, expect, vi } from "vitest";
import { KataStore } from "../../src/backends/kata.js";
import {
  addCommand,
  updateCommand,
  rmCommand,
  listCommand,
  showCommand,
} from "../../src/commands/crud.js";
import {
  startCommand,
  doneCommand,
  reopenCommand,
  holdCommand,
  unholdCommand,
  blockCommand,
  unblockCommand,
  readyCommand,
  mvCommand,
} from "../../src/commands/state.js";
import { pruneCommand, renderCommand } from "../../src/commands/maintain.js";
import { publicFollowupCommand } from "../../src/commands/public-followup.js";

function issue(id: string, title: string) {
  return {
    uid: "uid-" + id,
    qualified_id: "fm#" + id,
    short_id: id,
    title,
    status: "open",
    body: "",
    created_at: new Date().toISOString(),
    metadata: {} as Record<string, string | boolean>,
    labels: [] as string[],
    blocks: [] as { uid: string; qualified_id: string; status: string }[],
    blocked_by: [] as { uid: string; qualified_id: string; status: string }[],
    scheduled_on_date: "",
    subtasks: false,
  };
}

function fixture(failOnce?: string) {
  const issues: ReturnType<typeof issue>[] = [];
  const writes: string[] = [];
  const comments: string[] = [];
  const store = new KataStore(
    { bin: "wrapper", project: "fm", workspace: "local" },
    (bin, argv, input) => {
      expect(bin).toBe("wrapper");
      expect(argv.slice(0, 5)).toEqual([
        "--json",
        "--project",
        "fm",
        "--workspace",
        "local",
      ]);
      const args = argv.slice(5),
        [cmd, sub] = args;
      const value = (key: string) => args[args.indexOf(key) + 1];
      const ok = (data: unknown = {}) => ({
        status: 0,
        stdout: JSON.stringify(data),
        stderr: "",
      });
      const fail = (message: string) => ({
        status: 3,
        stdout: "",
        stderr: JSON.stringify({
          error: { kind: "validation", message, hint: "finish children" },
        }),
      });
      if (cmd === "list") {
        expect(args).toEqual([
          "list",
          "--status",
          "all",
          "--limit",
          "0",
          "--sort",
          "oldest",
        ]);
        return ok({ issues });
      }
      if (cmd === "show") {
        expect(args).toEqual(["show", "--", issues[0].qualified_id]);
        return ok({ comments: comments.map((body) => ({ body })) });
      }
      writes.push(cmd);
      if (cmd === failOnce) {
        failOnce = undefined;
        return fail("interrupted");
      }
      expect(args).toContain("--");
      const [ref, key, val] = args.slice(args.indexOf("--") + 1);
      const lookup = (id: string) => issues.find((i) => i.qualified_id === id)!;
      const item =
        cmd === "create" ? issue("k" + issues.length, ref) : lookup(ref);
      switch (cmd) {
        case "create":
          if (
            !args.includes("--force-new") &&
            issues.some((i) => i.title === ref)
          )
            return fail("similar issue");
          issues.push(item);
          for (const [i, arg] of args.entries())
            if (arg === "--meta") {
              const pair = args[i + 1],
                at = pair.indexOf("=");
              item.metadata[pair.slice(0, at)] = pair.slice(at + 1);
            }
          break;
        case "edit":
          if (args.includes("--title")) item.title = value("--title");
          break;
        case "meta":
          if (sub === "set") item.metadata[key] = val;
          else delete item.metadata[key];
          break;
        case "label":
          item.labels = sub === "add" ? [key] : [];
          break;
        case "comment":
          comments.push(input!);
          break;
        case "close":
          expect(args).toContain("--done");
          if (
            value("-m").length < 40 ||
            !(
              args.includes("--pr") ||
              value("--evidence").startsWith("external:")
            )
          )
            return fail("missing evidence");
          if (item.subtasks) return fail("open subtasks");
          item.status = "closed";
          break;
        case "reopen":
          item.status = "open";
          break;
        case "delete":
          expect(value("--confirm")).toBe("DELETE " + ref);
          expect(args).toContain("--force");
          issues.splice(issues.indexOf(item), 1);
          break;
        default:
          throw Error(cmd);
      }
      if (cmd === "create" || cmd === "edit") {
        if (args.includes("--body-stdin"))
          item.body = input!.replace(/[\r\n]+$/, "");
        if (args.includes("--blocked-by"))
          item.blocked_by.push(lookup(value("--blocked-by")));
        if (args.includes("--remove-blocked-by"))
          item.blocked_by = item.blocked_by.filter(
            (p) => p.qualified_id !== value("--remove-blocked-by"),
          );
      }
      return ok();
    },
  );
  return {
    ctx: { store, config: { backend: "kata", path: "unused", doneKeep: 10 } },
    issues,
    writes,
    comments,
  };
}

describe("kata backend", () => {
  it.each(["tasks_axi.data", "tasks_axi.state"])(
    "identifies invalid %s",
    async (key) => {
      const { ctx, issues } = fixture();
      issues.push(issue("abc", "Ship"));
      issues[0].metadata[key] = "bad";
      await expect(ctx.store.list({})).rejects.toThrow(`${key} on fm#abc`);
    },
  );

  it("rejects a stored public-followup kind", async () => {
    const { ctx, issues } = fixture();
    issues.push(issue("abc", "Ship"));
    issues[0].metadata["tasks_axi.data"] = '{"kind":"public-followup"}';
    await expect(ctx.store.list({})).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Invalid tasks_axi.data on fm#abc",
    });
  });

  it.each(["", "bad id"])("rejects stored id %j", async (id) => {
    const { ctx, issues } = fixture();
    issues.push(issue("abc", "Ship"));
    issues[0].metadata["tasks_axi.id"] = id;
    await expect(ctx.store.list({})).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      suggestions: [expect.stringContaining("fm#abc")],
    });
  });

  it("rejects malformed dates on managed holds", async () => {
    const { ctx, issues } = fixture();
    issues.push(issue("abc", "Ship"));
    issues[0].metadata["tasks_axi.hold_reason"] = "wait";
    issues[0].metadata["tasks_axi.hold_until"] = "01/01/2099";
    await expect(ctx.store.list({})).rejects.toThrow(
      "tasks_axi.hold_until on fm#abc",
    );
  });

  it("protects open dependents outside the project", async () => {
    const { ctx, issues, writes } = fixture();
    issues.push(issue("abc", "Ship"));
    const peer = { uid: "other", qualified_id: "other#def", status: "open" };
    issues[0].blocks.push(peer);
    await expect(ctx.store.remove("abc")).rejects.toThrow("other#def");
    expect(writes).toEqual([]);
    peer.status = "closed";
    await ctx.store.remove("abc");
    expect(issues).toHaveLength(0);
  });

  it("names both issues sharing a task id", async () => {
    const { ctx, issues } = fixture();
    issues.push(issue("abc", "Ship"), issue("def", "Other"));
    for (const i of issues) i.metadata["tasks_axi.id"] = "shared";
    await expect(ctx.store.list({})).rejects.toThrow(/shared.*fm#abc.*fm#def/);
  });

  it.each([
    ["--report", "notes.txt"],
    ["--pr", "https://github.com/org/repo/issues/1"],
  ])("rejects invalid %s before closing", async (flag, value) => {
    const { ctx, issues, writes } = fixture();
    issues.push(issue("abc", "Ship"));
    await expect(doneCommand(["abc", flag, value], ctx)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(writes).toEqual([]);
  });

  it("clears abandoned hold fields when retrying without them", async () => {
    const { ctx, issues } = fixture("label");
    issues.push(issue("abc", "Ship"));
    const args = ["abc", "--reason", "wait"];
    await expect(
      holdCommand([...args, "--until", "2099-01-01", "--kind", "future"], ctx),
    ).rejects.toThrow("interrupted");
    await holdCommand(args, ctx);
    expect((await ctx.store.get("abc"))?.hold).toEqual({ reason: "wait" });
  });

  it("repairs a hold after label failure", async () => {
    const { ctx, issues } = fixture("label");
    issues.push(issue("abc", "Ship"));
    const args = ["abc", "--reason", "wait", "--until", "2099-01-01"];
    await expect(holdCommand(args, ctx)).rejects.toThrow("interrupted");
    expect((await ctx.store.get("abc"))?.hold).toBeUndefined();
    await holdCommand(args, ctx);
    expect(issues[0].labels).toEqual(["held"]);
    expect((await ctx.store.get("abc"))?.hold).toMatchObject({
      reason: "wait",
      until: "2099-01-01",
    });
  });

  it("reads the issue after a competing writer releases the lock", async () => {
    const { ctx, issues } = fixture();
    issues.push(issue("abc", "Ship"));
    let pending: Promise<unknown>;
    await withLock(join(tmpdir(), "tasks-axi-kata"), () => {
      pending = ctx.store.update("abc", { addBodyLines: ["second"] });
      issues[0].body = "first";
    });
    await pending!;
    expect(issues[0].body).toBe("first\nsecond");
  });

  it("serializes duplicate creates and note appends", async () => {
    const {
      ctx: { store },
      issues,
    } = fixture();
    const create = () => store.create({ id: "abc", title: "Ship" });
    const results = await Promise.allSettled([create(), create()]);
    expect(results.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(issues).toHaveLength(1);
    await Promise.all(
      ["first", "second"].map((note) =>
        store.update("abc", { addBodyLines: [note] }),
      ),
    );
    expect(issues[0].body.split("\n").sort()).toEqual(["first", "second"]);
  });

  it("keeps the caller id and typed fields through firstmate's lifecycle", async () => {
    const { ctx, issues } = fixture();
    await addCommand(
      ["fm-a", "Dispatch", "--repo", "fm", "--kind", "ship"],
      ctx,
    );
    expect(await listCommand([], ctx)).toContain("fm-a");
    expect(await showCommand(["fm-a"], ctx)).toContain("Dispatch");
    await startCommand(["fm-a"], ctx);
    expect(issues[0].metadata["tasks_axi.state"]).toBe("in_flight");
    await holdCommand(
      [
        "fm-a",
        "--reason",
        "wait",
        "--kind",
        "captain",
        "--until",
        "2099-01-01",
      ],
      ctx,
    );
    expect(issues[0].labels).toEqual(["held"]);
    expect((await ctx.store.get("fm-a"))?.hold).toEqual({
      kind: "captain",
      reason: "wait",
      until: "2099-01-01",
    });
    expect(await readyCommand([], ctx)).not.toContain("fm-a");
    await unholdCommand(["fm-a"], ctx);
    expect(issues[0].labels).toEqual([]);
    await doneCommand(["fm-a", "--report", "data/fm-a/report.md"], ctx);
    expect(issues[0].metadata["tasks_axi.state"]).toBe("in_flight");
    expect(await ctx.store.get("fm-a")).toMatchObject({
      id: "fm-a",
      kind: "ship",
      repo: "fm",
      state: "done",
      title: "Dispatch data/fm-a/report.md",
    });
    issues[0].status = "open";
    expect((await ctx.store.get("fm-a"))?.state).toBe("in_flight");
  });

  it("only records links and notes after a successful close", async () => {
    const { ctx, issues } = fixture();
    await addCommand(["abc", "Ship"], ctx);
    issues[0].subtasks = true;
    const pr = "https://github.com/example/example/pull/1";
    const args = ["abc", "--pr", pr, "--note", "tested"];
    await expect(doneCommand(args, ctx)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "open subtasks",
    });
    expect(issues[0]).toMatchObject({
      title: "Ship",
      body: "",
      status: "open",
    });
    issues[0].subtasks = false;
    await doneCommand(args, ctx);
    await doneCommand(args, ctx);
    expect(issues[0]).toMatchObject({
      title: "Ship " + pr,
      body: "tested",
      status: "closed",
    });
    await reopenCommand(["abc"], ctx);
    expect((await ctx.store.get("abc"))?.state).toBe("queued");
    await doneCommand(["abc"], ctx);
    expect(issues[0].status).toBe("closed");
  });

  it("maps blocker uids to tasks and protects active dependencies", async () => {
    const { ctx, issues } = fixture();
    issues.push(issue("xy12", "Native"));
    await addCommand(["aaa", "Same", "--blocked-by", "xy12"], ctx);
    await addCommand(["bbb", "Same"], ctx);
    expect(await readyCommand([], ctx)).not.toContain("aaa");
    await expect(rmCommand(["xy12"], ctx)).rejects.toThrow(/blocking/);
    await unblockCommand(["aaa", "--by", "xy12"], ctx);
    await blockCommand(["aaa", "--by", "bbb"], ctx);
    expect((await ctx.store.get("aaa"))?.deps).toEqual([
      { type: "blocked-by", id: "bbb" },
    ]);
    await rmCommand(["xy12"], ctx);
    expect(issues).toHaveLength(2);
  });

  it("archives before replacing a body and ignores trailing newlines on retry", async () => {
    const { ctx, writes, comments } = fixture();
    await addCommand(["aaa", "Task", "--body", "old"], ctx);
    const args = ["aaa", "--body", "new\n", "--archive-body"];
    await updateCommand(args, ctx);
    await updateCommand(args, ctx);
    expect(writes).toEqual([
      "create",
      "comment",
      "edit",
      "meta",
      "meta",
      "meta",
      "meta",
    ]);
    expect(comments).toEqual(["old"]);
  });

  it("archives only once when retrying a refused body edit", async () => {
    const { ctx, comments, issues } = fixture("edit");
    await addCommand(["aaa", "Task", "--body", "old"], ctx);
    const args = ["aaa", "--body", "new", "--archive-body"];
    await expect(updateCommand(args, ctx)).rejects.toThrow("interrupted");
    expect(comments).toEqual(["old"]);
    await updateCommand(args, ctx);
    expect(comments).toEqual(["old"]);
    expect(issues[0].body).toBe("new");
  });

  it("keeps timed schedules out of ready until the scheduled minute", async () => {
    const { ctx, issues } = fixture();
    const item = issue("later", "Later");
    issues.push(item);
    item.scheduled_on_date = "2026-06-01";
    item.metadata.scheduled_on = "2026-06-01T23:59";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-06-01T23:58"));
      expect(await readyCommand([], ctx)).toContain("count: 0");
      vi.setSystemTime(new Date("2026-06-01T23:59"));
      expect(await readyCommand([], ctx)).toContain("count: 1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sorts keys when writing typed data", async () => {
    const { ctx, issues } = fixture();
    await ctx.store.create({
      id: "sorted",
      title: "Sorted",
      kind: "ship",
      repo: "fm",
      hold: { reason: "wait", kind: "captain" },
    });
    expect(issues[0].metadata["tasks_axi.data"]).toBe(
      '{"hold_kind":"captain","kind":"ship","repo":"fm"}',
    );
  });

  it("derives leading kinds on create and for native issues", async () => {
    const { ctx, issues } = fixture();
    issues.push(issue("native", "SCOUT: investigate"));
    expect(await ctx.store.create({ id: "new", title: "SCOUT: explore" }))
      .toMatchObject({ kind: "scout" });
    expect((await ctx.store.list({ kind: "scout" })).items).toHaveLength(2);
  });

  it("projects native gates without persisting them", async () => {
    const { ctx, issues, writes } = fixture();
    issues.push(
      issue("ext", "External"),
      issue("park", "Parked"),
      issue("later", "Future"),
    );
    issues[0].blocked_by.push({
      uid: "other",
      qualified_id: "other#1234",
      status: "open",
    });
    issues[1].metadata.someday = true;
    issues[2].scheduled_on_date = "2099-01-01";
    expect(await readyCommand([], ctx)).toContain("count: 0");
    for (const item of issues) {
      await expect(unholdCommand([item.short_id], ctx)).rejects.toThrow(
        /in kata/,
      );
      await updateCommand([item.short_id, "--body", "edited"], ctx);
      expect(item.metadata["tasks_axi.data"]).toBe("{}");
      expect(item.metadata["tasks_axi.hold_until"]).toBeUndefined();
      expect(item.metadata["tasks_axi.hold_reason"]).toBeUndefined();
    }
    expect(writes).toEqual(issues.flatMap(() => ["edit", "meta", "meta"]));
  });

  it("refuses unsupported commands before writing", async () => {
    const { ctx, writes } = fixture();
    for (const command of [
      mvCommand,
      publicFollowupCommand,
      pruneCommand,
      renderCommand,
    ])
      await expect(command([], ctx)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    expect(writes).toEqual([]);
  });

  it("names the binary setting when kata is missing", async () => {
    await expect(
      new KataStore({ bin: "nonexistent-tasks-axi-test-kata" }).list({}),
    ).rejects.toThrow("[kata] bin");
  });
});
