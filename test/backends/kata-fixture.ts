import { expect } from "vitest";
import { KataStore } from "../../src/backends/kata.js";
export function issue(id: string, title: string) {
  return {
    uid: "uid-" + id,
    qualified_id: "fm#" + id,
    short_id: id,
    title,
    status: "open",
    body: "",
    created_at: new Date().toISOString(),
    metadata: {} as Record<string, string | boolean>,
    priority: undefined as number | undefined,
    labels: [] as string[],
    blocks: [] as { uid: string; qualified_id: string; status: string }[],
    blocked_by: [] as { uid: string; qualified_id: string; status: string }[],
    scheduled_on_date: "",
    subtasks: false,
  };
}

export function fixture(failOnce?: string, occurrence = 1) {
  const issues: ReturnType<typeof issue>[] = [];
  const ready: ReturnType<typeof issue>[] = [];
  const writes: string[] = [];
  const comments: string[] = [];
  const runner = (bin: string, argv: string[], input?: string) => {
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
    if (!["list", "ready", "show"].includes(cmd)) writes.push(cmd);
    if (cmd === failOnce && --occurrence === 0) {
      failOnce = undefined;
      return fail("interrupted");
    }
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
    if (cmd === "ready") return ok({ issues: ready });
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
            args.includes("--pr") || value("--evidence").startsWith("external:")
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
      if (args.includes("--priority"))
        item.priority =
          value("--priority") === "none"
            ? undefined
            : Number(value("--priority"));
      else if (cmd === "create") item.priority = 2;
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
  };
  const store = new KataStore(
    { bin: "wrapper", project: "fm", workspace: "local" },
    runner,
  );
  return {
    runner,
    ctx: { store, config: { backend: "kata", path: "unused", doneKeep: 10 } },
    issues,
    ready,
    writes,
    comments,
  };
}
