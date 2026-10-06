let current = "";
let depth = 0;
let inString = false;
let escaped = false;

function emit(text: string): void {
  try {
    const parsed = JSON.parse(text);
    const events = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of events) {
      const event = item.event ?? item;
      const request = event.request ?? item.request ?? {};
      const response = event.response ?? item.response ?? {};
      let path: string | undefined;
      try {
        path = new URL(request.url).pathname;
      } catch {}
      const logs = Array.isArray(event.logs) ? event.logs : Array.isArray(item.logs) ? item.logs : [];
      const exceptions = Array.isArray(event.exceptions)
        ? event.exceptions
        : Array.isArray(item.exceptions)
          ? item.exceptions
          : [];
      const logLevels: Record<string, number> = {};
      for (const entry of logs) {
        const level = String(entry.level ?? entry.severity ?? "unknown");
        logLevels[level] = (logLevels[level] ?? 0) + 1;
      }
      process.stdout.write(
        JSON.stringify({
          timestamp: event.eventTimestamp ?? event.timestamp ?? item.eventTimestamp ?? item.timestamp,
          script: event.scriptName ?? event.script ?? item.scriptName,
          outcome: event.outcome ?? item.outcome,
          method: request.method,
          path,
          status: response.status ?? event.status ?? item.status,
          logCount: logs.length,
          logLevels,
          exceptionCount: exceptions.length,
        }) + "\n"
      );
    }
  } catch {}
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  for (const char of chunk) {
    if (depth === 0 && current.length === 0) {
      if (char !== "{" && char !== "[") continue;
      current = char;
      depth = 1;
      inString = false;
      escaped = false;
      continue;
    }
    current += char;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) {
        emit(current);
        current = "";
      }
    }
  }
});

process.stdin.on("end", () => {
  if (current) emit(current);
});
