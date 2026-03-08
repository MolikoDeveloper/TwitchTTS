type Level = "debug" | "info" | "warn" | "error" | "success";

const RESET = "\u001b[0m";
const COLORS = {
  dim: "\u001b[2m",
  gray: "\u001b[90m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  blue: "\u001b[34m",
  magenta: "\u001b[35m",
  cyan: "\u001b[36m",
  brightBlue: "\u001b[94m",
} as const;

const LEVEL_COLOR: Record<Level, string> = {
  debug: COLORS.gray,
  info: COLORS.blue,
  warn: COLORS.yellow,
  error: COLORS.red,
  success: COLORS.green,
};

function supportsColor(): boolean {
  if (process.env.NO_COLOR) {
    return false;
  }
  if (process.env.FORCE_COLOR === "0") {
    return false;
  }
  if (process.env.FORCE_COLOR) {
    return true;
  }
  return Boolean(process.stderr.isTTY);
}

function paint(text: string, color: string): string {
  if (!supportsColor()) {
    return text;
  }
  return `${color}${text}${RESET}`;
}

function timestamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function scopeColor(scope: string): string {
  let hash = 0;
  for (let i = 0; i < scope.length; i += 1) {
    hash = ((hash << 5) - hash + scope.charCodeAt(i)) | 0;
  }
  const palette = [COLORS.cyan, COLORS.magenta, COLORS.brightBlue, COLORS.green, COLORS.yellow];
  return palette[Math.abs(hash) % palette.length] ?? COLORS.cyan;
}

function formatLine(scope: string, level: Level, message: string): string {
  const ts = paint(timestamp(), COLORS.dim);
  const scopeLabel = paint(scope.toUpperCase(), scopeColor(scope));
  const levelLabel = paint(level.toUpperCase(), LEVEL_COLOR[level]);
  return `${ts} ${scopeLabel} ${levelLabel} ${message}`;
}

function writeLine(scope: string, level: Level, message: string): void {
  process.stderr.write(`${formatLine(scope, level, message)}\n`);
}

export function logger(scope: string) {
  return {
    debug: (message: string) => writeLine(scope, "debug", message),
    info: (message: string) => writeLine(scope, "info", message),
    warn: (message: string) => writeLine(scope, "warn", message),
    error: (message: string) => writeLine(scope, "error", message),
    success: (message: string) => writeLine(scope, "success", message),
    raw: (message: string) => process.stderr.write(`${message}\n`),
  };
}

export function logPythonLine(line: string): void {
  const log = logger("python");
  const text = line.trim();
  if (!text) {
    return;
  }
  const lower = text.toLowerCase();
  if (lower.includes("failed") || lower.includes("error") || lower.includes("traceback")) {
    log.error(text);
    return;
  }
  if (lower.includes("warning") || lower.includes("not valid and may be ignored")) {
    log.warn(text);
    return;
  }
  if (lower.includes("model loaded") || lower.includes(" done ")) {
    log.success(text);
    return;
  }
  if (lower.includes("start") || lower.includes("loading")) {
    log.debug(text);
    return;
  }
  log.info(text);
}
