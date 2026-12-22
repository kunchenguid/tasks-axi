import { spawnSync } from "node:child_process";
import type { KataConfig } from "../config.js";
import { currentLocalDate, isHoldActive } from "../derive.js";
import { AxiError, notFound, unsupported } from "../errors.js";
import type {
  Dep,
  Hold,
  State,
  Task,
  TaskInput,
  TaskPatch,
  TaskQuery,
  TransitionOpts,
} from "../model.js";
import type { Store } from "../store.js";
import {
  applyPatch,
  appendTitleLink,
  requireNoActiveDependents,
} from "./markdown.js";
import { deriveLinks } from "./markdown-grammar.js";

interface Peer {
  uid: string;
  qualified_id: string;
  status: string;
}

interface Issue extends Peer {
  short_id: string;
  title: string;
  body: string;
  priority?: number;
  metadata: Record<string, string | boolean>;
  created_at: string;
  closed_at?: string;
  blocked_by?: Peer[];
  scheduled_on_date?: string;
}

// `managed` is the hold tasks-axi saved on the issue. `native` is a read-only
// hold derived from kata's own blockers, someday flag, or schedule; it is kept
// separate so an edit never saves it as a tasks-axi hold.
interface Row {
  task: Task;
  ref: string;
  native?: Hold;
  managed?: Hold;
}

type Runner = (
  bin: string,
  args: string[],
  input?: string,
) => {
  stdout: string;
  stderr: string;
  status: number | null;
  error?: NodeJS.ErrnoException;
};
const run: Runner = (bin, args, input) =>
  spawnSync(bin, args, { encoding: "utf8", input, maxBuffer: Infinity });

function taskId(issue: Issue) {
  return String(issue.metadata?.["tasks_axi.id"] || issue.short_id);
}

function data({ kind, repo, hold, meta }: Task) {
  return JSON.stringify({ kind, repo, hold_kind: hold?.kind, meta });
}

function projectIssue(issue: Issue, ids: Map<string, string>): Row {
  const m = issue.metadata ?? {};
  const fields = JSON.parse(String(m["tasks_axi.data"] ?? "{}"));
  const reason = m["tasks_axi.hold_reason"];
  const managed: Hold | undefined = reason
    ? {
        reason: String(reason),
        kind: fields.hold_kind,
        until: m["tasks_axi.hold_until"] as string | undefined,
      }
    : undefined;
  const task: Task = {
    id: taskId(issue),
    title: issue.title,
    body: issue.body || undefined,
    state:
      issue.status === "closed"
        ? "done"
        : m["tasks_axi.state"] === "in_flight"
          ? "in_flight"
          : "queued",
    kind: fields.kind,
    repo: fields.repo,
    meta: fields.meta,
    hold: managed,
    priority: issue.priority,
    created: currentLocalDate(new Date(issue.created_at)),
    closed: issue.closed_at
      ? currentLocalDate(new Date(issue.closed_at))
      : undefined,
    links: deriveLinks(issue.title),
    deps: [],
  };
  let native: Hold | undefined;
  for (const peer of issue.blocked_by ?? []) {
    const id = ids.get(peer.uid);
    if (id) task.deps.push({ type: "blocked-by", id });
    else if (peer.status === "open")
      native = {
        reason: `blocked in kata by ${peer.qualified_id}`,
        kind: "external",
      };
  }
  if (m.someday === true || m.someday === "true")
    native ??= { reason: "someday in kata", kind: "parked" };
  if (issue.scheduled_on_date && issue.scheduled_on_date > currentLocalDate())
    native ??= {
      reason: "scheduled in kata",
      kind: "future",
      until: issue.scheduled_on_date,
    };
  if (native && task.state !== "done" && !isHoldActive(task))
    task.hold = native;
  return { task, ref: issue.qualified_id, managed, native };
}

function find(rows: Row[], id: string) {
  const row = rows.find((r) => r.task.id === id);
  if (!row) throw notFound(id);
  return row;
}

function blocker(rows: Row[], id: string, dep: Dep) {
  if (dep.type !== "blocked-by") throw unsupported(dep.type, "kata");
  if (id === dep.id)
    throw new AxiError("A task cannot block itself", "VALIDATION_ERROR");
  return find(rows, dep.id).ref;
}

export class KataStore implements Store {
  constructor(
    private config: KataConfig = {},
    private runner: Runner = run,
  ) {}

  capabilities() {
    return {
      backend: "kata",
      deps: true,
      comments: true,
      fullTextSearch: true,
      prune: false,
      realtimeSync: false,
      customStates: false,
      serverMintsIds: false,
      publicFollowups: false,
    };
  }

  private call(args: string[], input?: string) {
    const { bin = "kata", project, workspace } = this.config;
    const result = this.runner(
      bin,
      [
        "--json",
        ...(project ? ["--project", project] : []),
        ...(workspace ? ["--workspace", workspace] : []),
        ...args,
      ],
      input,
    );
    if (result.error)
      throw new AxiError(
        result.error.code === "ENOENT"
          ? `Cannot find ${bin}. Set [kata] bin to the kata executable`
          : result.error.message,
        "UNKNOWN",
      );
    let response;
    try {
      response = JSON.parse(result.stdout || result.stderr);
    } catch {
      throw new AxiError(result.stderr || "Invalid JSON from kata", "UNKNOWN");
    }
    const error = response.error;
    if (result.status !== 0 || error)
      throw new AxiError(
        error?.message || "kata failed without an error message",
        error?.kind === "validation"
          ? "VALIDATION_ERROR"
          : error?.kind === "not_found"
            ? "NOT_FOUND"
            : error?.kind === "conflict"
              ? "CONFLICT"
              : "UNKNOWN",
        error?.hint ? [error.hint] : [],
      );
    return response;
  }

  private rows() {
    const issues: Issue[] = this.call([
      "list",
      "--status",
      "all",
      "--limit",
      "0",
      "--sort",
      "oldest",
    ]).issues;
    const ids = new Map(issues.map((i) => [i.uid, taskId(i)]));
    if (new Set(ids.values()).size !== issues.length)
      throw new AxiError(
        "Two issues in the kata project have the same task id",
        "CONFLICT",
        ["Give one of them a different `tasks_axi.id` with `kata meta set`"],
      );
    return issues.map((i) => projectIssue(i, ids));
  }

  async list(q: TaskQuery) {
    const items = this.rows()
      .map((r) => r.task)
      .filter(
        (t) =>
          (!q.state || q.state === t.state) &&
          (!q.repo || q.repo === t.repo) &&
          (!q.kind || q.kind === t.kind),
      );
    return {
      items:
        q.limit !== undefined && q.limit >= 0 ? items.slice(0, q.limit) : items,
      total: items.length,
    };
  }

  async get(id: string) {
    return this.rows().find((r) => r.task.id === id)?.task ?? null;
  }

  async create(input: TaskInput) {
    if (input.kind === "public-followup" || input.public_followup)
      throw unsupported("public-followup", "kata");
    const rows = this.rows();
    if (rows.some((r) => r.task.id === input.id))
      throw new AxiError(`Task "${input.id}" already exists`, "CONFLICT");
    const task: Task = {
      ...input,
      created: input.created ?? currentLocalDate(),
      state: input.state ?? "queued",
      deps: input.deps ?? [],
      links: [],
      body: input.body?.replace(/[\r\n]+$/, "") || undefined,
    };
    for (const link of input.links ?? [])
      task.title = appendTitleLink(task.title, link);
    task.links = deriveLinks(task.title);
    const args = [
      "create",
      "--force-new",
      "--meta",
      `tasks_axi.id=${task.id}`,
      "--meta",
      `tasks_axi.state=${task.state}`,
      "--meta",
      `tasks_axi.data=${data(task)}`,
    ];
    if (task.priority !== undefined)
      args.push("--priority", String(task.priority));
    if (task.body) args.push("--body-stdin");
    if (task.hold) {
      args.push(
        "--label",
        "held",
        "--meta",
        `tasks_axi.hold_reason=${task.hold.reason}`,
      );
      if (task.hold.until)
        args.push("--meta", `tasks_axi.hold_until=${task.hold.until}`);
    }
    for (const dep of task.deps)
      args.push("--blocked-by", blocker(rows, task.id, dep));
    this.call([...args, "--", task.title], task.body);
    return task;
  }

  private meta(ref: string, key: string, value?: string) {
    this.call([
      "meta",
      value === undefined ? "unset" : "set",
      "--",
      ref,
      "tasks_axi." + key,
      ...(value === undefined ? [] : [value]),
    ]);
  }

  private write(row: Row, patch: TaskPatch) {
    const { ref, managed, native } = row;
    if (native && row.task.hold === native && patch.hold === null)
      throw new AxiError(
        `Cannot unhold "${row.task.id}" (${native.reason}): change that in kata`,
        "VALIDATION_ERROR",
      );
    const before = { ...row.task, hold: managed };
    const task = { ...before };
    const changed = applyPatch(task, {
      ...patch,
      body: patch.body?.replace(/[\r\n]+$/, ""),
    });
    const args = ["edit"];
    if (before.title !== task.title) args.push("--title", task.title);
    if (before.priority !== task.priority)
      args.push("--priority", String(task.priority));
    if (before.body !== task.body) {
      if (patch.archiveBody && before.body) {
        this.call(["comment", "--body-stdin", "--", ref], before.body);
        changed.push("archive");
      }
      args.push("--body-stdin");
    }
    if (args.length > 1)
      this.call(
        [...args, "--", ref],
        before.body !== task.body ? (task.body ?? "") : undefined,
      );
    if (data(before) !== data(task)) this.meta(ref, "data", data(task));
    if (managed?.reason !== task.hold?.reason)
      this.meta(ref, "hold_reason", task.hold?.reason);
    if (managed?.until !== task.hold?.until)
      this.meta(ref, "hold_until", task.hold?.until);
    if (!!managed !== !!task.hold)
      this.call(["label", task.hold ? "add" : "rm", "--", ref, "held"]);
    if (native && task.state !== "done" && !isHoldActive(task))
      task.hold = native;
    return { task, changed };
  }

  async update(id: string, patch: TaskPatch) {
    return this.write(find(this.rows(), id), patch);
  }

  async transition(id: string, to: State, opts: TransitionOpts = {}) {
    const row = find(this.rows(), id);
    const { task, ref } = row;
    if (to === "done") {
      const { pr, report, note } = opts;
      const message =
        "Marked done through the tasks-axi kata backend: " +
        [id, pr, report, note].filter(Boolean).join(" ");
      if (task.state !== "done")
        this.call([
          "close",
          "--done",
          "-m",
          message,
          ...(pr ? ["--pr", pr] : ["--evidence", "external:" + message]),
          "--",
          ref,
        ]);
      task.state = "done";
      task.closed ??= opts.date ?? currentLocalDate();
      return this.write(row, {
        addLinks: [
          ...(pr ? [{ kind: "pr" as const, url: pr }] : []),
          ...(report ? [{ kind: "report" as const, url: report }] : []),
        ],
        addBodyLines: note ? [note] : [],
      }).task;
    }
    if (task.state !== to) this.meta(ref, "state", to);
    if (task.state === "done") this.call(["reopen", "--", ref]);
    task.state = to;
    delete task.closed;
    return this.write(row, {}).task;
  }

  async remove(id: string) {
    const rows = this.rows(),
      { task, ref } = find(rows, id);
    requireNoActiveDependents(
      rows.map((r) => r.task),
      id,
    );
    this.call(["delete", "--force", "--confirm", "DELETE " + ref, "--", ref]);
    return task;
  }

  private edge(id: string, dep: Dep, add: boolean) {
    const rows = this.rows(),
      { task, ref } = find(rows, id);
    if (task.deps.some((d) => d.id === dep.id) === add) return false;
    this.call([
      "edit",
      add ? "--blocked-by" : "--remove-blocked-by",
      blocker(rows, id, dep),
      "--",
      ref,
    ]);
    return true;
  }

  async addDep(id: string, dep: Dep) {
    return this.edge(id, dep, true);
  }

  async removeDep(id: string, dep: Dep) {
    return this.edge(id, dep, false);
  }

  async updatePublicFollowup(): Promise<Task> {
    throw unsupported("public-followup", "kata");
  }
}
