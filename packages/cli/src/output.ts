import type { EventSink } from "@panio/core";

import { formatError, formatEvent } from "./events.ts";
import type { CliRuntime, EventView, Lines, Output, TextWriter } from "./types.ts";

const writeStdout: TextWriter = (text) => {
  process.stdout.write(text);
};
const writeStderr: TextWriter = (text) => {
  process.stderr.write(text);
};

function writeLines(write: TextWriter, lines: Lines): void {
  if (lines.length > 0) {
    write(`${lines.join("\n")}\n`);
  }
}

export function createOutput(
  json: boolean,
  { stdout = writeStdout, stderr = writeStderr }: CliRuntime,
): Output {
  const printRecords = (records: readonly object[]): void =>
    writeLines(
      stdout,
      records.map((record) => JSON.stringify(record)),
    );
  return json
    ? {
        print: printRecords,
        fail: (error) => printRecords([{ type: "error", ...error }]),
      }
    : {
        print: (_, text) => writeLines(stdout, text()),
        fail: (error) => writeLines(stderr, formatError(error)),
      };
}

/** Ctrl-C reaches compilers too, so failures after an abort are its result. */
export function createEventSink(
  output: Output,
  view: EventView,
  signal: AbortSignal | undefined,
): EventSink {
  return (event) => {
    if (event.type !== "error") {
      output.print([event], () => formatEvent(event, view));
    } else if (signal?.aborted !== true) {
      output.fail(event);
    }
  };
}
