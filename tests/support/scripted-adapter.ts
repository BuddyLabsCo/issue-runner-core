/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import type { TestTerminal } from "./cli-dependencies.ts";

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
        expected?: string,
      ) => {
        const tab = await plugin.createTab({
          cwd: options.cwd,
          label: options.label,
          env: {},
          submitKey: "Shift+Enter",
          signal: options.signal,
        });
        sessions.set(tab.handle, tab);
        const returned = await plugin.execute(tab.handle, options.command);
        // Invalid null is deliberately preserved for runtime validation tests.
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
        const reference = returned === undefined ? expected : returned;
        return {
          handle: tab.handle,
          ...(reference === undefined
            ? {}
            : { nativeSessionReference: reference }),
        };
      };
      return {
        startSession: (options) => open(options),
        resumeSession: (options) =>
          open(options, options.nativeSessionReference),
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
