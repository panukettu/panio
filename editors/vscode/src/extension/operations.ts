import path from "node:path";

import * as vscode from "vscode";

import type {
  Diagnostic,
  ErrorEvent,
  Operation,
  OperationResult,
  PanioEvent,
  ProcessExit,
  Services,
} from "./types.ts";

const STEPS: ReadonlyMap<string, string> = new Map([
  ["install_start", "downloading"],
  ["download_progress", "downloading"],
  ["extract_start", "extracting"],
  ["compile_start", "compiling"],
]);

function progressMessage(event: PanioEvent): string | undefined {
  if (event.type === "flash_progress") {
    return `${event.stage} ${event.percent}%`;
  }
  const step = event.type === "build_event" ? STEPS.get(event.step) : undefined;
  return step && event.type === "build_event"
    ? `${step} ${path.basename(event.subject)}`
    : undefined;
}

function formatDiagnostic(
  root: string,
  { file, line, col, severity, code, message }: Diagnostic,
): string {
  const text = `${severity} [${code}]: ${message}`;
  return file === "" ? text : `${path.join(root, file)}:${line}:${col}: ${text}`;
}

/** Compile errors come as diagnostics, without an error event. */
export function failureOf(
  { code, stderr }: ProcessExit,
  events: readonly PanioEvent[],
): ErrorEvent | undefined {
  const error = events.find((event) => event.type === "error");
  const isExplained =
    code === 0 ||
    events.some(
      (event) =>
        event.type === "doctor_report" ||
        (event.type === "diagnostics" &&
          event.diagnostics.some(({ severity }) => severity === "error")),
    );
  const message = stderr.trim() || `panio ended with code ${code}`;
  return error ?? (isExplained ? undefined : { type: "error", code: "", message, candidates: [] });
}

async function execute(
  { cli, checks, output }: Services,
  { root, args }: Operation,
  progress: vscode.Progress<{ readonly message: string }>,
  signal: AbortSignal,
): Promise<OperationResult> {
  const events: PanioEvent[] = [];
  const exit = await cli.run(
    root,
    args,
    (event) => {
      events.push(event);
      checks.observe(root, event);
      const message = progressMessage(event);
      if (message !== undefined) {
        progress.report({ message });
      }
      for (const diagnostic of event.type === "diagnostics" ? event.diagnostics : []) {
        output.appendLine(formatDiagnostic(root, diagnostic));
      }
    },
    signal,
  );
  return { isOk: exit.code === 0, cancelled: false, events, failure: failureOf(exit, events) };
}

/** Runs a `panio` command with a notification that shows its progress. */
export async function runOperation(
  services: Services,
  operation: Operation,
): Promise<OperationResult> {
  const controller = new AbortController();
  const { title, cancellable = true } = operation;
  const options = { location: vscode.ProgressLocation.Notification, title, cancellable };
  return vscode.window.withProgress(options, async (progress, token) => {
    token.onCancellationRequested(() => controller.abort());
    try {
      return await execute(services, operation, progress, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        return { isOk: false, cancelled: true, events: [], failure: undefined };
      }
      throw error;
    }
  });
}
