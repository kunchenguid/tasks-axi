import { isDeepStrictEqual } from "node:util";
import { isAbsolute, resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import {
  doneMetadataPatch,
  MarkdownStore,
  requireNoSplitDeps,
  taskToInput,
} from "../backends/markdown.js";
import {
  parseNonNegativeIntegerFlag,
  requireNoUnknownFlags,
  requireNonEmptyFlagValue,
  requireNonEmptySingleLineFlagValue,
  requirePositionals,
  requireId,
  takeBoolFlag,
  takeFlag,
} from "../args.js";
import { renderMutation, stateLabel, taskToJson } from "../confirm.js";
import { resolveConfig } from "../config.js";
import { createStore, requireCtx, type TasksContext } from "../context.js";
import {
  blockedIds,
  heldTasks,
  readyPublicFollowups,
  readyTasks,
} from "../derive.js";
import { AxiError, notFound, partialMoveError } from "../errors.js";
import { formatCountLine } from "../format.js";
import { validateDependencyId } from "../id.js";
import type {
  Dep,
  Hold,
  HoldKind,
  Task,
} from "../model.js";
import { HOLD_KINDS } from "../model.js";
import { PUBLIC_FOLLOWUP_KIND } from "../public-followup.js";
import type { Store } from "../store.js";
import { getSuggestions } from "../suggestions.js";
import { renderHelp, renderOutput } from "../toon.js";
import { renderTaskDetail, renderTaskList, showFullTextHint } from "../view.js";

export const START_HELP = `usage: tasks-axi start <id>
Move a task to In flight (idempotent).
flags:
  --json   print the resulting task as a JSON object
examples:
  tasks-axi start firstmate-treehouse-lease-adopt`;

export const DONE_HELP = `usage: tasks-axi done <id> [flags]
aliases: close
Re-running on an already Done task backfills links/notes without changing the close date.
flags:
  --pr <url>, --report <path>, --note "<text>"
  --keep <n> (default from config), --no-prune
  --json   print the resulting task as a JSON object
examples:
  tasks-axi done sm-idle-handoff-q8 --pr https://github.com/o/r/pull/42
  tasks-axi done fj-task-q1 --pr https://forgejo.example.com/o/r/pulls/39
  tasks-axi done pr31-review-r6 --report data/pr31-review-r6/report.md`;

export const REOPEN_HELP = `usage: tasks-axi reopen <id>
Move a Done/In flight task back to Queued (idempotent).
flags:
  --json   print the resulting task as a JSON object`;

export const BLOCK_HELP = `usage: tasks-axi block <id> --by <other>
Record a blocked-by dependency edge (idempotent).
The blocker named by --by must already exist.
flags:
  --json   print the resulting task as a JSON object
examples:
  tasks-axi block firstmate-treehouse-lease-adopt --by treehouse-lease-t4`;

export const UNBLOCK_HELP = `usage: tasks-axi unblock <id> --by <other>
Clear a blocked-by dependency edge (idempotent).
flags:
  --json   print the resulting task as a JSON object`;

export const HOLD_HELP = `usage: tasks-axi hold <id> --reason "<text>" [flags]
Record a structured dispatch hold (idempotent).
flags:
  --reason "<text>"   required single-line reason; no parentheses
  --until YYYY-MM-DD  date gate; inactive on and after that date
  --kind captain|external|load|parked|future
  --json   print the resulting task as a JSON object
examples:
  tasks-axi hold fm-x --reason "captain decision pending" --kind captain
  tasks-axi hold future-q1 --reason "start after launch" --until 2026-07-10`;

export const UNHOLD_HELP = `usage: tasks-axi unhold <id>
Clear a structured dispatch hold (idempotent).
flags:
  --json   print the resulting task as a JSON object`;

export const READY_HELP = `usage: tasks-axi ready [--repo <name>] [--include-held]
List unblocked, unheld queued work dispatchable right now.
Public-followup obligations are never dispatchable and appear only in the separate
ready_public_followups group; use tasks-axi public-followup ready for their full payloads.
Held work is excluded by default; --include-held shows it in a separate held group.`;

export const MV_HELP = `usage: tasks-axi mv <id> [<id>...] (--to <path-or-dir> | --to-root <dir>)
Move one or more tasks to a markdown backlog (--to), or to the store an existing
directory is configured to use (--to-root).
Between markdown files the move is atomic. With kata on either side, every task is
copied before any original is removed.
Moving out of kata does not copy comments (including bodies saved by
update --archive-body), labels or parent links. Comments stay on the soft-deleted
issue. Do not kata restore it while the task exists elsewhere: that makes a second
copy, and if the task has moved back to the same project, the duplicate id stops
every command.
To move into a kata home, use --to-root; --to always writes markdown.
mv does not remove an original that was edited during the move, but it can miss a
direct kata edit, which ignores the tasks-axi lock.
If creating a copy in kata fails, kata may have made it anyway, so check the
destination for every id before running mv again.
Pass a whole connected set (a blocker and its dependents) to move it together;
their blocked-by links and reason strings are preserved byte-exact.
Duplicate ids are ignored after their first occurrence.
Refuses if a moved item's dependency or active dependent would be stranded in the other
file - include the whole set, or move the missing endpoint there first.
flags:
  --json   print the result as a JSON object
examples:
  tasks-axi mv hibit-cert-cleanup --to ../homemux/data/backlog.md
  tasks-axi mv blocker-b1 dependent-d2 --to ../homemux/data/backlog.md`;

export async function startCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(args, 1, 1, START_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const already = current.state === "in_flight";
  const task = already ? current : await store.transition(id, "in_flight");
  const all = (await store.list({})).items;
  return renderMutation({
    json,
    confirm: already
      ? `start ${id} already in flight`
      : `start ${id} -> ${stateLabel(task.state)}`,
    already,
    jsonPayload: {
      ok: true,
      action: "start",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "start",
      id,
      state: task.state,
      globals: context?.suggestionGlobals,
    }),
  });
}

export async function doneCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store, config } = requireCtx(context);
  const args = [...rawArgs];

  const json = takeBoolFlag(args, "--json");
  const pr = requireNonEmptyFlagValue("--pr", takeFlag(args, "--pr"));
  const report = requireNonEmptyFlagValue(
    "--report",
    takeFlag(args, "--report"),
  );
  const note = requireNonEmptyFlagValue("--note", takeFlag(args, "--note"));
  const keepRaw = takeFlag(args, "--keep");
  const noPrune = takeBoolFlag(args, "--no-prune");
  const positionals = requirePositionals(args, 1, 1, DONE_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");
  const keep = parseNonNegativeIntegerFlag("--keep", keepRaw, config.doneKeep);

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const opts: { pr?: string; report?: string; note?: string } = {};
  if (pr !== undefined) opts.pr = pr;
  if (report !== undefined) opts.report = report;
  if (note !== undefined) opts.note = note;

  if (current.state === "done") {
    const patch = doneMetadataPatch(pr, report, note);
    const hasPatch = Object.keys(patch).length > 0;
    let task = current;
    let changed = false;
    if (hasPatch) {
      const result = await store.update(id, patch);
      task = result.task;
      changed = result.changed.length > 0;
    }
    const pruned = await pruneDone(store, keep, noPrune);
    const all = (await store.list({})).items;
    return renderMutation({
      json,
      confirm: `done ${id} already -> ${stateLabel(task.state)}${doneExtras(pr, report)}${prunedNote(pruned)}`,
      already: true,
      jsonPayload: {
        ok: true,
        action: "done",
        already: true,
        pruned,
        task: taskToJson(task, all),
      },
      ...(changed
        ? { detail: renderTaskDetail(task, all, false, showFullTextHint(task)) }
        : {}),
      suggestions: getSuggestions({
        action: "done",
        id,
        state: task.state,
        globals: context?.suggestionGlobals,
      }),
    });
  }

  const task = await store.transition(id, "done", opts);
  const pruned = await pruneDone(store, keep, noPrune);
  const all = (await store.list({})).items;

  return renderMutation({
    json,
    confirm: `done ${id} -> ${stateLabel(task.state)}${doneExtras(pr, report)}${prunedNote(pruned)}`,
    jsonPayload: {
      ok: true,
      action: "done",
      pruned,
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "done",
      id,
      state: task.state,
      globals: context?.suggestionGlobals,
    }),
  });
}

/** The `(pr X, report Y)` parenthetical for a done confirmation, omitted when bare. */
function doneExtras(
  pr: string | undefined,
  report: string | undefined,
): string {
  const parts: string[] = [];
  if (pr !== undefined) parts.push(`pr ${pr}`);
  if (report !== undefined) parts.push(`report ${report}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** A trailing `; pruned N` note, shown only when something was archived. */
function prunedNote(pruned: number): string {
  return pruned > 0 ? `; pruned ${pruned}` : "";
}

async function pruneDone(
  store: Store,
  keep: number,
  noPrune: boolean,
): Promise<number> {
  if (noPrune || !store.prune) return 0;
  const result = await store.prune({
    state: "done",
    keep,
    archive: true,
  });
  return result.archived;
}

export async function reopenCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(
    args,
    1,
    1,
    REOPEN_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const already = current.state === "queued";
  const task = already ? current : await store.transition(id, "queued");
  const all = (await store.list({})).items;
  return renderMutation({
    json,
    confirm: already
      ? `reopen ${id} already queued`
      : `reopen ${id} -> ${stateLabel(task.state)}`,
    already,
    jsonPayload: {
      ok: true,
      action: "reopen",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "reopen",
      id,
      state: task.state,
      globals: context?.suggestionGlobals,
    }),
  });
}

function requireBy(args: string[]): string {
  const by = takeFlag(args, "--by");
  if (!by) {
    throw new AxiError("--by <id> is required", "VALIDATION_ERROR", [
      "Name the other task, e.g. `--by treehouse-lease-t4`",
    ]);
  }
  return validateDependencyId(by);
}

function requireHoldReason(value: string | undefined): string {
  const checked = requireNonEmptySingleLineFlagValue("--reason", value);
  if (checked === undefined) {
    throw new AxiError("--reason <text> is required", "VALIDATION_ERROR", [
      'Pass a reason, e.g. --reason "captain decision pending"',
    ]);
  }
  if (/[()]/.test(checked)) {
    throw new AxiError(
      "--reason must not contain parentheses",
      "VALIDATION_ERROR",
      ["Parentheses are reserved for markdown hold tags"],
    );
  }
  return checked.trim();
}

function parseHoldKind(value: string | undefined): HoldKind | undefined {
  const checked = requireNonEmptySingleLineFlagValue("--kind", value);
  if (checked === undefined) return undefined;
  if (!(HOLD_KINDS as readonly string[]).includes(checked)) {
    throw new AxiError(
      `--kind must be one of ${HOLD_KINDS.join(", ")}`,
      "VALIDATION_ERROR",
    );
  }
  return checked as HoldKind;
}

function parseDateFlag(
  flag: string,
  value: string | undefined,
): string | undefined {
  const checked = requireNonEmptySingleLineFlagValue(flag, value);
  if (checked === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checked)) {
    throw new AxiError(`${flag} must be YYYY-MM-DD`, "VALIDATION_ERROR");
  }
  return checked;
}

function sameHold(left: Hold | undefined, right: Hold | undefined): boolean {
  return (
    left?.reason === right?.reason &&
    left?.kind === right?.kind &&
    left?.until === right?.until
  );
}

async function requireExistingBlocker(store: Store, id: string): Promise<void> {
  if (await store.get(id)) return;
  throw new AxiError(`blocker "${id}" not found`, "VALIDATION_ERROR", [
    "Create the blocker task first, or choose an existing task id",
  ]);
}

export async function blockCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const by = requireBy(args);
  const positionals = requirePositionals(args, 1, 1, BLOCK_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });
  if (by === id) {
    throw new AxiError("A task cannot block itself", "VALIDATION_ERROR");
  }
  await requireExistingBlocker(store, by);
  const dep: Dep = { type: "blocked-by", id: by };
  const added = await store.addDep(id, dep);

  const all = (await store.list({})).items;
  const task = all.find((t) => t.id === id) ?? current;
  return renderMutation({
    json,
    confirm: added
      ? `block ${id} -> blocked-by ${by}`
      : `block ${id} already blocked-by ${by}`,
    already: !added,
    jsonPayload: {
      ok: true,
      action: "block",
      ...(added ? {} : { already: true }),
      blocked_by: by,
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "block",
      id,
      globals: context?.suggestionGlobals,
    }),
  });
}

export async function unblockCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const by = requireBy(args);
  const positionals = requirePositionals(
    args,
    1,
    1,
    UNBLOCK_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });
  const removed = await store.removeDep(id, { type: "blocked-by", id: by });

  const all = (await store.list({})).items;
  const task = all.find((t) => t.id === id) ?? current;
  return renderMutation({
    json,
    confirm: removed
      ? `unblock ${id} -> cleared ${by}`
      : `unblock ${id} already not blocked-by ${by}`,
    already: !removed,
    jsonPayload: {
      ok: true,
      action: "unblock",
      ...(removed ? {} : { already: true }),
      blocked_by: by,
      task: taskToJson(task, all),
    },
    suggestions: getSuggestions({
      action: "unblock",
      id,
      globals: context?.suggestionGlobals,
    }),
  });
}

export async function holdCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const reason = requireHoldReason(takeFlag(args, "--reason"));
  const until = parseDateFlag("--until", takeFlag(args, "--until"));
  const kind = parseHoldKind(takeFlag(args, "--kind"));
  const positionals = requirePositionals(args, 1, 1, HOLD_HELP.split("\n")[0]);
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const hold: Hold = {
    reason,
    ...(kind !== undefined ? { kind } : {}),
    ...(until !== undefined ? { until } : {}),
  };
  const already = sameHold(current.hold, hold);
  const task = already ? current : (await store.update(id, { hold })).task;
  const all = (await store.list({})).items;
  return renderMutation({
    json,
    confirm: already
      ? `hold ${id} already held`
      : `hold ${id} -> held${holdAttrs(hold)}`,
    already,
    jsonPayload: {
      ok: true,
      action: "hold",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    detail: renderTaskDetail(task, all, false, showFullTextHint(task)),
    suggestions:
      task.kind === PUBLIC_FOLLOWUP_KIND
        ? []
        : getSuggestions({
            action: "hold",
            id,
            globals: context?.suggestionGlobals,
          }),
  });
}

function holdAttrs(hold: Hold): string {
  const parts: string[] = [];
  if (hold.kind) parts.push(hold.kind);
  if (hold.until) parts.push(`until ${hold.until}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

export async function unholdCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const json = takeBoolFlag(args, "--json");
  const positionals = requirePositionals(
    args,
    1,
    1,
    UNHOLD_HELP.split("\n")[0],
  );
  const id = requireId(positionals[0], "id");

  const current = await store.get(id);
  if (!current) throw notFound(id, { globals: context?.suggestionGlobals });

  const already = current.hold === undefined;
  const task = already
    ? current
    : (await store.update(id, { hold: null })).task;
  const all = (await store.list({})).items;
  return renderMutation({
    json,
    confirm: already
      ? `unhold ${id} already not held`
      : `unhold ${id} -> cleared`,
    already,
    jsonPayload: {
      ok: true,
      action: "unhold",
      ...(already ? { already: true } : {}),
      task: taskToJson(task, all),
    },
    detail: renderTaskDetail(task, all, false, showFullTextHint(task)),
    suggestions:
      task.kind === PUBLIC_FOLLOWUP_KIND
        ? []
        : getSuggestions({
            action: "unhold",
            id,
            globals: context?.suggestionGlobals,
          }),
  });
}

export async function readyCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store } = requireCtx(context);
  const args = [...rawArgs];
  const repo = requireNonEmptySingleLineFlagValue(
    "--repo",
    takeFlag(args, "--repo"),
  );
  const includeHeld = takeBoolFlag(args, "--include-held");
  requirePositionals(args, 0, 0, READY_HELP.split("\n")[0]);

  const all = (await store.list({})).items;
  let items = readyTasks(all);
  const blocked = blockedIds(all);
  let held = heldTasks(all).filter(
    (t) =>
      t.state === "queued" &&
      t.kind !== PUBLIC_FOLLOWUP_KIND &&
      !blocked.has(t.id),
  );
  let publicFollowups = readyPublicFollowups(all);
  if (repo) items = items.filter((t) => t.repo === repo);
  if (repo) held = held.filter((t) => t.repo === repo);
  if (repo) publicFollowups = publicFollowups.filter((t) => t.repo === repo);
  const isEmpty = items.length === 0;

  const blocks: string[] = [formatCountLine({ count: items.length })];
  if (isEmpty) {
    blocks.push("ready: 0 unblocked queued tasks");
  } else {
    blocks.push(renderTaskList("ready", items, all));
  }
  if (publicFollowups.length > 0) {
    blocks.push(
      renderTaskList("ready_public_followups", publicFollowups, all, [
        { type: "field", key: "delivery_state" },
      ]),
    );
  } else {
    blocks.push("ready_public_followups: 0 delivery-ready obligations");
  }
  if (includeHeld && held.length > 0) {
    blocks.push(
      renderTaskList("held", held, all, [
        { type: "field", key: "hold_reason" },
        { type: "field", key: "hold_kind" },
        { type: "field", key: "hold_until" },
      ]),
    );
  }
  blocks.push(
    renderHelp(
      getSuggestions({
        action: "ready",
        isEmpty,
        globals: context?.suggestionGlobals,
        filters: {
          ...(repo !== undefined ? { repo } : {}),
        },
      }),
    ),
  );
  return renderOutput(blocks);
}

function resolveBacklogTarget(to: string): string {
  const base = isAbsolute(to) ? to : resolve(process.cwd(), to);
  if (existsSync(base) && statSync(base).isDirectory()) {
    for (const candidate of ["data/backlog.md", "backlog.md"]) {
      const full = resolve(base, candidate);
      if (existsSync(full)) return full;
    }
    return resolve(base, "data/backlog.md");
  }
  return base;
}

export async function mvCommand(
  rawArgs: string[],
  context?: TasksContext,
): Promise<string> {
  const { store, config } = requireCtx(context);
  const args = [...rawArgs];

  const json = takeBoolFlag(args, "--json");
  const to = requireNonEmptySingleLineFlagValue("--to", takeFlag(args, "--to"));
  const root = requireNonEmptySingleLineFlagValue(
    "--to-root",
    takeFlag(args, "--to-root"),
  );
  if (root !== undefined && to !== undefined)
    throw new AxiError(
      "--to and --to-root cannot be used together",
      "VALIDATION_ERROR",
      [
        "No tasks were moved; use --to for a markdown backlog or --to-root for a directory's configured store",
      ],
    );
  if (to === undefined && root === undefined) {
    throw new AxiError(
      "--to <path-or-dir> or --to-root <dir> is required",
      "VALIDATION_ERROR",
      [
        "No tasks were moved; name the destination, e.g. `--to ../other/data/backlog.md` or `--to-root ../other`",
      ],
    );
  }
  requireNoUnknownFlags(args);
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  if (positionals.length === 0) {
    throw new AxiError("Expected at least one task id", "VALIDATION_ERROR", [
      MV_HELP.split("\n")[0],
    ]);
  }
  const ids = [...new Set(positionals.map((p) => requireId(p, "id")))];

  if (root && (!existsSync(root) || !statSync(root).isDirectory()))
    throw new AxiError(
      `--to-root is not an existing directory: ${root}`,
      "VALIDATION_ERROR",
      ["No tasks were moved; correct the path or create the directory first"],
    );
  const cwd = resolve(root ?? ".");
  const destination = root ? resolveConfig({ cwd, env: {} }) : undefined;
  const targetPath = destination
    ? destination.kata
      ? cwd
      : destination.path
    : resolveBacklogTarget(to!);
  const target = destination
    ? createStore(destination, cwd)
    : new MarkdownStore({ path: targetPath });
  if (
    store instanceof MarkdownStore &&
    target instanceof MarkdownStore &&
    resolve(targetPath) === resolve(config.path)
  ) {
    throw new AxiError(
      "The destination is the current backlog",
      "VALIDATION_ERROR",
      [
        "No tasks were moved; name a different destination with `--to` or `--to-root`",
      ],
    );
  }

  if (store instanceof MarkdownStore && target instanceof MarkdownStore) {
    for (const id of ids) {
      if (!(await store.get(id)))
        throw notFound(id, { globals: context?.suggestionGlobals });
    }
    await store.moveManyTo(ids, target);
  } else await copyTasks(store, target, ids, context?.suggestionGlobals);
  const single = ids.length === 1;
  return renderMutation({
    json,
    confirm: single
      ? `mv ${ids[0]} -> ${targetPath}`
      : `mv ${ids.join(" ")} -> ${targetPath}`,
    jsonPayload: {
      ok: true,
      action: "mv",
      ...(single ? { id: ids[0] } : { ids }),
      from: config.kataRoot ?? config.path,
      to: targetPath,
    },
    suggestions: getSuggestions({
      action: "mv",
      id: ids[0],
      globals: context?.suggestionGlobals,
    }),
  });
}

// Reads the copies back, since a successful create does not prove one was saved.
async function createCopies(target: Store, tasks: Task[], copies: Task[]) {
  for (const task of tasks) copies.push(await target.create(taskToInput(task)));
  const saved = (await target.list({})).items;
  const missing = tasks.find((task) => !saved.some((t) => t.id === task.id));
  if (missing)
    throw new AxiError(
      `Task "${missing.id}" is missing from the destination after it was copied`,
      "CONFLICT",
      ["The source was left as it is; check the destination before retrying"],
    );
}

async function copyTasks(
  source: Store,
  target: Store,
  ids: string[],
  globals: TasksContext["suggestionGlobals"],
) {
  const originals = (await source.list({}, ids)).items;
  const pending = new Map<string, Task>();
  for (const id of ids) {
    const task = originals.find((t) => t.id === id);
    if (!task) throw notFound(id, { globals });
    pending.set(id, task);
  }
  const destination = (await target.list({})).items;
  for (const id of ids) {
    if (destination.some((t) => t.id === id))
      throw new AxiError(
        `Task "${id}" already exists in the destination backlog`,
        "CONFLICT",
        [
          "No tasks were moved; if both homes use the same kata project, choose another destination. Otherwise an interrupted move may have left this copy, so compare the two before removing either",
        ],
      );
  }
  requireNoSplitDeps(originals, destination, ids);
  const caps = target.capabilities();
  const unsupportedHint =
    "No tasks were moved; leave this task out, or use --to to move it to a markdown backlog";
  const ordered: Task[] = [];
  while (pending.size) {
    const task = [...pending.values()].find((t) =>
      t.deps.every((d) => !pending.has(d.id)),
    );
    if (!task)
      throw new AxiError(
        `Cannot move tasks in or blocked by a dependency cycle: ${[...pending.keys()].join(", ")}`,
        "VALIDATION_ERROR",
        [
          "No tasks were moved; remove a dependency that forms the cycle, then run `mv` again",
        ],
      );
    if (
      !caps.publicFollowups &&
      (task.kind === PUBLIC_FOLLOWUP_KIND || task.public_followup)
    )
      throw new AxiError(
        `Cannot move "${task.id}": the ${caps.backend} backend does not support public follow-ups`,
        "UNSUPPORTED",
        [unsupportedHint],
      );
    if (caps.backend === "kata") {
      if (task.state === "done")
        throw new AxiError(
          `Cannot move "${task.id}": the kata backend does not accept Done tasks`,
          "UNSUPPORTED",
          [unsupportedHint],
        );
      const edge = task.deps.find((d) => d.type !== "blocked-by");
      if (edge)
        throw new AxiError(
          `Cannot move "${task.id}": the kata backend does not support its ${edge.type} dependency on "${edge.id}"`,
          "UNSUPPORTED",
          [unsupportedHint],
        );
    }
    ordered.push(task);
    pending.delete(task.id);
  }

  // Destination copies of the tasks now in both stores, blockers first.
  const copies: Task[] = [];
  const remainingIds = () => copies.map((task) => task.id).join(", ");
  let removing: string | undefined;
  try {
    await createCopies(target, ordered, copies);
    const current = (await source.list({}, ids)).items;
    for (const task of ordered) {
      const original = current.find((t) => t.id === task.id);
      if (!isDeepStrictEqual(task, original))
        throw new AxiError(
          `Task "${task.id}" was changed or removed in the source during the move`,
          "CONFLICT",
          [
            "The copies were removed from the destination and the source was left as it is; check it, then run `mv` again",
          ],
        );
    }
    while (copies.length) {
      const original = ordered[copies.length - 1];
      removing = original.id;
      await source.remove(removing, original);
      copies.pop();
    }
  } catch (error) {
    if (
      removing &&
      (copies.length < ordered.length ||
        !(await source.get(removing).catch(() => null)))
    )
      throw new AxiError(
        `Move partially completed; every task is in the destination, but these may still be in the source: ${remainingIds()}`,
        "CONFLICT",
        [
          "Compare any still in the source with their copies and carry newer edits to the destination. Then remove the originals with `tasks-axi rm`, last listed first; do not run `mv` again",
          `Source removal failed: ${String(error)}`,
        ],
      );
    const failed = removing ? undefined : ordered[copies.length];
    let rollbackError: unknown;
    for (let i = copies.length - 1; i >= 0; i--) {
      try {
        await target.remove(copies[i].id, copies[i]);
        copies.splice(i, 1);
      } catch (failure) {
        rollbackError ??= failure;
      }
    }
    if (copies.length) {
      if (failed) copies.push(failed);
      throw partialMoveError(remainingIds(), error, rollbackError);
    }
    if (failed && error instanceof Error)
      error.message = `Task "${failed.id}" may exist in the destination. No tasks were moved. ${error.message}`;
    throw error;
  }
}
