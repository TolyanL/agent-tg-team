import type { Runtime } from "./runtime.js";

export function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function toolFail(runtime: Runtime, err: unknown) {
  const message = runtime.describeError(err);
  process.stderr.write(`[agent-tg-team] tool error: ${message}\n`);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}
