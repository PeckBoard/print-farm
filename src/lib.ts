// Hook + tool dispatch: routes each hook delivery to its handler. The
// component export lives in `index.ts`.

import { skip, allow, cancel, errMsg } from "./verdict";
import { serveHttp, serveAuthed, errorBody } from "./http";
import { TOOLS } from "./tools";
import { runSliceJobs } from "./slice";

export function dispatch(hook: string, payload: any): string {
  switch (hook) {
    case "mcp.tool.invoke":
      return handleInvoke(payload);
    case "http.request.before":
      return serveHttp(payload);
    case "http.request.authed":
      return serveAuthed(payload);
    case "schedule.fire":
      // Background slicing: queued jobs run here, one per firing, within
      // the call deadline (programs cannot outlive a call).
      try {
        runSliceJobs();
      } catch (e) {
        return JSON.stringify({ verdict: "skip", error: errMsg(e) });
      }
      return skip();
    default:
      return skip();
  }
}

function handleInvoke(payload: any): string {
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return cancel("malformed invoke payload: not an object");
  }
  const tool: string = typeof payload.tool === "string" ? payload.tool : "";
  const fn = TOOLS[tool];
  if (!fn) return cancel(`print-farm does not provide tool '${tool}'`);
  try {
    return allow(fn(payload.arguments ?? {}));
  } catch (e) {
    // A handler error is a normal tool result (the agent sees the message,
    // plus the fix when the printer refused for lack of Developer Mode).
    return allow(errorBody(e));
  }
}
