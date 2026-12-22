import { isDeepStrictEqual } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "./lock.js";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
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
import { validateId } from "../id.js";
import { PUBLIC_FOLLOWUP_KIND, sortCanonical } from "../public-followup.js";
import type { Store } from "../store.js";
import {
  applyPatch,
  DATE_RE,
  doneMetadataPatch,
  queryTasks,
  appendTitleLink,
  requireNoActiveDependents,
} from "./markdown.js";
import { deriveLinks, leadingKind } from "./markdown-grammar.js";

const ERROR_CODES: Record<string, string> = {
  validation: "VALIDATION_ERROR",
  not_found: "NOT_FOUND",
  conflict: "CONFLICT",
};

function mutate<T>(fn: () => T) {
  return withLock(join(tmpdir(), "tasks-axi-kata"), fn, { timeoutMs: 30_000 });
}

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
  blocks?: Peer[];
  blocked_by?: Peer[];
}

// `managed` is the hold tasks-axi saved on the issue. `native` is a read-only
// hold derived from kata's own blockers, someday flag, or schedule; it is kept
// separate so an edit never saves it as a tasks-axi hold.
interface Row {
  task: Task;
  ref: string;
  fields: { created?: string | null; reasons?: Record<string, string> };
  native?: Hold;
  scheduled: boolean;
  managed?: Hold;
  blocks?: Peer[];
}

type Runner = (
  bin: string,
  args: string[],
  input?: string,
  cwd?: string,
) => Pick<SpawnSyncReturns<string>, "stdout" | "stderr" | "status"> & {
  error?: NodeJS.ErrnoException;
};
const run: Runner = (bin, args, input, cwd) =>
  spawnSync(bin, args, { cwd, encoding: "utf8", input, maxBuffer: Infinity });

function taskId(issue: Issue) {
  return validateId(
    String(issue.metadata?.["tasks_axi.id"] ?? issue.short_id),
    [`Fix tasks_axi.id on ${issue.qualified_id} in kata`],
  );
}

function data({ kind, repo, hold, deps }: Task, created?: string | null) {
  const reasons = deps
    .filter((d) => d.reason !== undefined)
    .map((d) => [d.id, d.reason]);
  return JSON.stringify(
    sortCanonical({
      kind,
      repo,
      hold_kind: hold?.kind,
      created,
      reasons: reasons.length ? Object.fromEntries(reasons) : undefined,
    }),
  );
}

function issueState(issue: Issue): State {
  if (issue.status === "closed") return "done";
  const state = issue.metadata?.["tasks_axi.state"] ?? "queued";
  if (state !== "queued" && state !== "in_flight")
    throw new AxiError(
      `Invalid tasks_axi.state on ${issue.qualified_id}: ${state}`,
      "VALIDATION_ERROR",
    );
  return state;
}

function projectIssue(
  issue: Issue,
  ids: Map<string, string>,
  ready: Set<string>,
): Row {
  const m = issue.metadata ?? {};
  let fields;
  try {
    fields = JSON.parse(String(m["tasks_axi.data"] ?? "{}"));
    if (
      !fields ||
      typeof fields !== "object" ||
      Array.isArray(fields) ||
      (fields.created != null &&
        (typeof fields.created !== "string" ||
          !DATE_RE.test(fields.created))) ||
      (fields.reasons !== undefined &&
        (!fields.reasons ||
          typeof fields.reasons !== "object" ||
          Array.isArray(fields.reasons) ||
          Object.values(fields.reasons).some((v) => typeof v !== "string"))) ||
      fields.kind === PUBLIC_FOLLOWUP_KIND
    )
      throw new Error();
  } catch {
    throw new AxiError(
      `Invalid tasks_axi.data on ${issue.qualified_id}`,
      "VALIDATION_ERROR",
    );
  }
  const reason = m["tasks_axi.hold_reason"];
  const managed: Hold | undefined = reason
    ? {
        reason: String(reason),
        kind: fields.hold_kind,
        until: m["tasks_axi.hold_until"] as string | undefined,
      }
    : undefined;
  if (managed?.until !== undefined && !DATE_RE.test(managed.until))
    throw new AxiError(
      `Invalid tasks_axi.hold_until on ${issue.qualified_id}: expected YYYY-MM-DD`,
      "VALIDATION_ERROR",
    );
  const task: Task = {
    id: ids.get(issue.uid)!,
    title: issue.title,
    body: issue.body || undefined,
    state: issueState(issue),
    kind: fields.kind ?? leadingKind(issue.title),
    repo: fields.repo,
    hold: managed,
    priority: issue.priority,
    created:
      fields.created === null
        ? undefined
        : (fields.created ?? currentLocalDate(new Date(issue.created_at))),
    closed: issue.closed_at
      ? currentLocalDate(new Date(issue.closed_at))
      : undefined,
    links: deriveLinks(issue.title),
    deps: [],
  };
  let native: Hold | undefined;
  for (const peer of issue.blocked_by ?? []) {
    const id = ids.get(peer.uid);
    if (id) {
      const reason = fields.reasons?.[id];
      task.deps.push({
        type: "blocked-by",
        id,
        ...(typeof reason === "string" ? { reason } : {}),
      });
    } else if (peer.status === "open")
      native = {
        reason: `blocked in kata by ${peer.qualified_id}`,
        kind: "external",
      };
  }
  if (m.someday === true)
    native ??= { reason: "someday in kata", kind: "parked" };
  const scheduled =
    issue.status === "open" && !!m.scheduled_on && !ready.has(issue.uid);
  if (scheduled && !issue.blocked_by?.some((peer) => peer.status === "open"))
    native ??= { reason: "scheduled in kata", kind: "future" };
  if (native && task.state !== "done" && !isHoldActive(task))
    task.hold = native;
  return {
    task,
    fields,
    ref: issue.qualified_id,
    managed,
    native,
    scheduled,
    blocks: issue.blocks?.filter((peer) => !ids.has(peer.uid)),
  };
}

function requireNoExternalDependents(
  id: string,
  blocks?: Peer[],
  moving = false,
) {
  const peer = blocks?.find((p) => p.status === "open");
  if (peer)
    throw new AxiError(
      `Task "${id}" is still blocking ${peer.qualified_id}`,
      "VALIDATION_ERROR",
      [
        moving
          ? `No tasks were moved; unlink ${peer.qualified_id} in kata, then run \`mv\` again`
          : `The task was not removed; unlink ${peer.qualified_id} in kata first`,
      ],
    );
}

function find(rows: Row[], id: string) {
  const row = rows.find((r) => r.task.id === id);
  if (!row) throw notFound(id);
  return row;
}

// Moves always set `created`; a plain add leaves priority to kata's default.
function priorityArgs({ priority, created }: TaskInput) {
  if (priority === undefined && created === undefined) return [];
  return ["--priority", String(priority ?? "none")];
}

export class KataStore implements Store {
  constructor(
    private config: KataConfig,
    private runner: Runner = run,
    readonly cwd = process.cwd(),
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
    const { bin, project, workspace } = this.config;
    const result = this.runner(
      bin,
      [
        "--json",
        ...(project ? ["--project", project] : []),
        ...(workspace ? ["--workspace", workspace] : []),
        ...args,
      ],
      input,
      this.cwd,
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
        ERROR_CODES[error?.kind] ?? "UNKNOWN",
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
    const readyIssues: Issue[] = this.call(["ready"]).issues;
    const ready = new Set(readyIssues.map((issue) => issue.uid));
    const ids = new Map<string, string>();
    const refs = new Map<string, string>();
    for (const issue of issues) {
      const id = taskId(issue);
      const other = refs.get(id);
      if (other)
        throw new AxiError(
          `Duplicate task id "${id}" on ${other} and ${issue.qualified_id}`,
          "CONFLICT",
          ["Give one of them a different `tasks_axi.id` with `kata meta set`"],
        );
      ids.set(issue.uid, id);
      refs.set(id, issue.qualified_id);
    }
    return issues.map((i) => projectIssue(i, ids, ready));
  }

  async list(q: TaskQuery, movingIds?: readonly string[]) {
    const rows = this.rows();
    for (const { task, native, scheduled, blocks } of rows) {
      if (!movingIds?.includes(task.id)) continue;
      const reason =
        native?.reason ?? (scheduled ? "blocked and has a kata scheduled_on date that may have passed" : undefined);
      if (reason && task.state !== "done")
        throw new AxiError(
          `Cannot move "${task.id}" while it is ${reason}`,
          "UNSUPPORTED",
          ["No tasks were moved; change that in kata, then run `mv` again"],
        );
      requireNoExternalDependents(task.id, blocks, true);
    }
    return queryTasks(
      rows.map((r) => r.task),
      q,
    );
  }

  async get(id: string) {
    return this.rows().find((r) => r.task.id === id)?.task ?? null;
  }

  async create(input: TaskInput) {
    return mutate(async () => {
      if (input.kind === PUBLIC_FOLLOWUP_KIND)
        throw unsupported("public-followup", "kata");
      const rows = this.rows();
      if (rows.some((r) => r.task.id === input.id))
        throw new AxiError(`Task "${input.id}" already exists`, "CONFLICT");
      const task: Task = {
        ...input,
        kind: input.kind ?? leadingKind(input.title),
        created:
          input.created === null
            ? undefined
            : (input.created ?? currentLocalDate()),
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
        `tasks_axi.data=${data(task, input.created)}`,
      ];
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
      args.push(...priorityArgs(input));
      if (task.body) args.push("--body-stdin");
      for (const dep of task.deps)
        args.push("--blocked-by", find(rows, dep.id).ref);
      this.call([...args, "--", task.title], task.body);
      return (await this.get(task.id).catch(() => null)) ?? task;
    });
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
    const body = before.body === task.body ? undefined : (task.body ?? "");
    const args = ["edit"];
    if (before.title !== task.title) args.push("--title", task.title);
    if (before.priority !== task.priority)
      args.push("--priority", String(task.priority));
    if (body !== undefined) {
      if (patch.archiveBody && before.body) {
        const comments: { body: string }[] = this.call([
          "show",
          "--",
          ref,
        ]).comments;
        if (!comments.some((comment) => comment.body === before.body)) {
          this.call(["comment", "--body-stdin", "--", ref], before.body);
          changed.push("archive");
        }
      }
      args.push("--body-stdin");
    }
    if (args.length > 1) this.call([...args, "--", ref], body);
    this.meta(ref, "data", data(task, row.fields.created));
    this.meta(ref, "hold_until", task.hold?.until);
    if (!!managed !== !!task.hold)
      this.call(["label", task.hold ? "add" : "rm", "--", ref, "held"]);
    if (managed?.reason !== task.hold?.reason)
      this.meta(ref, "hold_reason", task.hold?.reason);
    if (native && task.state !== "done" && !isHoldActive(task))
      task.hold = native;
    return { task, changed };
  }

  async update(id: string, patch: TaskPatch) {
    return mutate(() => this.write(find(this.rows(), id), patch));
  }

  async transition(id: string, to: State, opts: TransitionOpts = {}) {
    return mutate(() => {
      const row = find(this.rows(), id);
      const { task, ref } = row;
      if (to === "done") {
        const { pr, report, note } = opts;
        const patch = doneMetadataPatch(pr, report, note);
        applyPatch({ ...task }, patch);
        const message =
          "Marked done through the tasks-axi kata backend: " +
          [id, pr, report, note].filter(Boolean).join(" ");
        if (task.state !== "done") {
          this.call([
            "close",
            "--done",
            "-m",
            message,
            ...(pr ? ["--pr", pr] : ["--evidence", "external:" + message]),
            "--",
            ref,
          ]);
        }
        task.state = "done";
        task.closed ??= currentLocalDate();
        return this.write(row, patch).task;
      }
      if (task.state !== to) this.meta(ref, "state", to);
      if (task.state === "done") this.call(["reopen", "--", ref]);
      task.state = to;
      delete task.closed;
      return this.write(row, {}).task;
    });
  }

  async remove(id: string, expected?: Task) {
    return mutate(() => {
      const rows = this.rows(),
        { task, ref, blocks } = find(rows, id);
      if (expected && !isDeepStrictEqual(task, expected))
        throw new AxiError(`Task "${id}" changed during the move`, "CONFLICT", [
          "No tasks were moved; check the task, then run `mv` again",
        ]);
      requireNoActiveDependents(
        rows.map((r) => r.task),
        id,
      );
      requireNoExternalDependents(id, blocks);
      this.call(["delete", "--force", "--confirm", "DELETE " + ref, "--", ref]);
      return task;
    });
  }

  private dropReason({ task, ref, managed, fields }: Row, id: string) {
    if (fields.reasons?.[id] === undefined) return;
    const deps = task.deps.filter((d) => d.id !== id);
    const stored = data({ ...task, hold: managed, deps }, fields.created);
    this.meta(ref, "data", stored);
  }

  private edge(id: string, dep: Dep, add: boolean) {
    return mutate(() => {
      const rows = this.rows(),
        row = find(rows, id);
      if (row.task.deps.some((d) => d.id === dep.id) === add) return false;
      const flag = add ? "--blocked-by" : "--remove-blocked-by";
      this.call(["edit", flag, find(rows, dep.id).ref, "--", row.ref]);
      this.dropReason(row, dep.id);
      return true;
    });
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
