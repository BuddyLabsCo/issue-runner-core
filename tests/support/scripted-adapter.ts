/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import type { TestTerminal } from "./cli-dependencies.ts";
import type { CoreNotification, RunStatus } from "../../src/adapter.ts";
import type { CliDependencies } from "../../src/cli.ts";

export function observeNotifications(
  deps: CliDependencies,
  deliver?: (notification: CoreNotification) => void | Promise<void>,
) {
  let read: (() => RunStatus) | undefined;
  const events: {
    notification: CoreNotification;
    status: RunStatus | undefined;
  }[] = [];
  deps.registerRun = async (getRun) => {
    read = getRun;
    return async () => {
      read = undefined;
    };
  };
  const create = deps.adapter.createPlatformAdapter.bind(deps.adapter);
  deps.adapter.createPlatformAdapter = async (...args) => ({
    ...(await create(...args)),
    onCoreNotification(notification) {
      events.push({ notification, status: read?.() });
      return deliver?.(notification);
    },
  });
  return events;
}

export function adapterModule(plugin: TestTerminal) {
  const calls: unknown[][] = [];
  return {
    contractVersion: 1 as const,
    calls,
    async createPlatformAdapter(
      ...args: [import("../../src/adapter.ts").PlatformAdapterConfig]
    ) {
      calls.push(args);
      const sessions = new Map<
        object,
        Awaited<ReturnType<TestTerminal["createTab"]>>
      >();
      const open = async (
        options: import("../../src/adapter.ts").SessionOptions,
      ) => {
        const tab = await plugin.createTab({
          cwd: options.cwd,
          label: options.label,
          env: {},
          submitKey: "Shift+Enter",
          signal: options.signal,
        });
        sessions.set(tab.handle, tab);
        const reference = await plugin.execute(tab.handle, options.command);
        return {
          handle: tab.handle,
          ...(reference === undefined
            ? {}
            : { nativeSessionReference: reference }),
        };
      };
      return {
        startSession: (options) => open(options),
        resumeSession: (options) => open(options),
        sendMessage: (handle, message) =>
          sessions.get(handle)!.io.submitText(message.text),
        closeSession: (handle) => plugin.closeTab(handle),
        async dispose() {
          /* No Run-level resources in this fake. */
        },
      } satisfies import("../../src/adapter.ts").PlatformAdapter;
    },
  };
}

// Drive an actual Session lifecycle failure rather than an ambiguous message failure.
export function sessionClosures(
  module: import("../../src/adapter.ts").PlatformAdapterModule,
) {
  const callbacks = new Map<
    object,
    (event: import("../../src/adapter.ts").AgentEvent) => void
  >();
  const create = module.createPlatformAdapter.bind(module);
  module.createPlatformAdapter = async (...args) => ({
    ...(await create(...args)),
    async subscribeSessionEvents(handle, callback) {
      callbacks.set(handle, callback);
      return async () => {
        callbacks.delete(handle);
      };
    },
  });
  return (handle: object) => callbacks.get(handle)!({ type: "session_closed" });
}
