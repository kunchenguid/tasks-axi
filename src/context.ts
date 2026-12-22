import { KataStore } from "./backends/kata.js";
import { MarkdownStore } from "./backends/markdown.js";
import {
  type ConfigOverrides,
  type ResolvedConfig,
  resolveConfig,
} from "./config.js";
import { AxiError } from "./errors.js";
import type { Store } from "./store.js";
import type { SuggestionGlobals } from "./suggestions.js";

/**
 * The resolved CLI context: the active backend Store plus the config that
 * selected it. The command layer only ever talks to `Store`, so swapping in
 * sqlite/remote backends (P2/P3) never touches arg parsing or rendering.
 */
export interface TasksContext {
  store: Store;
  config: ResolvedConfig;
  suggestionGlobals?: SuggestionGlobals;
}

export function resolveTasksContext(
  overrides: ConfigOverrides = {},
  suggestionGlobals?: SuggestionGlobals,
): TasksContext {
  const config = resolveConfig(overrides);

  const store = createStore(config, overrides.cwd ?? process.cwd());
  return {
    store,
    config,
    ...(suggestionGlobals ? { suggestionGlobals } : {}),
  };
}

/** Narrow an optional context to a present one (the resolver always sets it). */
export function requireCtx(ctx: TasksContext | undefined): TasksContext {
  if (!ctx) {
    throw new AxiError("backlog context was not resolved", "UNKNOWN");
  }
  return ctx;
}

export function createStore(config: ResolvedConfig, cwd: string): Store {
  if (config.backend !== "markdown" && !config.kata) {
    throw new AxiError(
      `Unsupported backend "${config.backend}"`,
      "UNSUPPORTED",
      ['Use "markdown" or "kata"'],
    );
  }

  return config.kata
    ? new KataStore(config.kata, undefined, cwd)
    : new MarkdownStore({
        path: config.path,
        ...(config.archivePath ? { archivePath: config.archivePath } : {}),
      });
}
