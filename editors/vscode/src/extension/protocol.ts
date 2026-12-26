import { isBoardId } from "#boards";

import type {
  BoardReadiness,
  BoardSummary,
  DetectedPort,
  Diagnostic,
  DoctorReport,
  EventDecoders,
  EventType,
  Fields,
  PackageStatus,
  PanioEvent,
} from "./types.ts";

const DECODERS: EventDecoders = {
  init_file: (fields) => ({ type: "init_file", path: text(fields, "path") }),
  diagnostics: (fields) => ({
    type: "diagnostics",
    diagnostics: records(fields, "diagnostics").map(decodeDiagnostic),
  }),
  memory_report: (fields) => ({
    type: "memory_report",
    report: { sramPct: count(record(fields, "report"), "sramPct") },
  }),
  build_event: (fields) => {
    const event = record(fields, "event");
    const subject = event["id"] ?? event["file"];
    return {
      type: "build_event",
      step: text(event, "type"),
      subject: typeof subject === "string" ? subject : "",
    };
  },
  build_complete: (fields) => {
    const result = record(fields, "result");
    return {
      type: "build_complete",
      flashBytes: count(result, "flashBytes"),
      sramBytes: count(result, "sramBytes"),
    };
  },
  flash_progress: (fields) => {
    const event = record(fields, "event");
    return {
      type: "flash_progress",
      stage: text(event, "stage"),
      percent: count(event, "percent"),
    };
  },
  flash_complete: (fields) => ({
    type: "flash_complete",
    port: text(record(fields, "event"), "port"),
  }),
  doctor_report: (fields) => ({
    type: "doctor_report",
    report: decodeReport(record(fields, "report")),
  }),
  ports: (fields) => ({ type: "ports", ports: records(fields, "ports").map(decodePort) }),
  error: (fields) => ({
    type: "error",
    code: text(fields, "code"),
    message: text(fields, "message"),
    candidates: "candidates" in fields ? records(fields, "candidates").map(decodePort) : [],
  }),
};

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFields(value: unknown): Fields {
  if (!isFields(value)) {
    throw new TypeError("expected a JSON object");
  }
  return value;
}

function record(fields: Fields, name: string): Fields {
  return toFields(fields[name]);
}

function text(fields: Fields, name: string): string {
  const value = fields[name];
  if (typeof value !== "string") {
    throw new TypeError(`"${name}" must be a string`);
  }
  return value;
}

function count(fields: Fields, name: string): number {
  const value = fields[name];
  if (typeof value !== "number") {
    throw new TypeError(`"${name}" must be a number`);
  }
  return value;
}

function list(fields: Fields, name: string): readonly unknown[] {
  const value = fields[name];
  if (!Array.isArray(value)) {
    throw new TypeError(`"${name}" must be an array`);
  }
  return value;
}

function records(fields: Fields, name: string): readonly Fields[] {
  return list(fields, name).map(toFields);
}

function nullableText(fields: Fields, name: string): string | null {
  return fields[name] === null ? null : text(fields, name);
}

function decodeDiagnostic(fields: Fields): Diagnostic {
  return {
    file: text(fields, "file"),
    line: count(fields, "line"),
    col: count(fields, "col"),
    code: text(fields, "code"),
    severity: fields["severity"] === "warning" ? "warning" : "error",
    message: text(fields, "message"),
  };
}

function decodePort(fields: Fields): DetectedPort {
  return {
    port: text(fields, "port"),
    kind: text(fields, "kind"),
    manufacturer: nullableText(fields, "manufacturer"),
    product: nullableText(fields, "product"),
  };
}

function decodePackage(fields: Fields): PackageStatus {
  return {
    id: text(fields, "id"),
    version: text(fields, "version"),
    location: fields["installed"] === null ? undefined : text(record(fields, "installed"), "root"),
  };
}

function decodeReadiness(fields: Fields): BoardReadiness {
  return { board: text(fields, "board"), missing: list(fields, "missing").map(String) };
}

function decodeReport(fields: Fields): DoctorReport {
  const flasher = record(fields, "flasher");
  return {
    packages: [...records(fields, "toolchains"), ...records(fields, "sdks")].map(decodePackage),
    boards: records(fields, "boards").map(decodeReadiness),
    flasherPath: flasher["ok"] === true ? text(flasher, "value") : undefined,
  };
}

function isEventType(type: string): type is EventType {
  return Object.hasOwn(DECODERS, type);
}

function parse<T>(line: string, decode: (fields: Fields) => T): T {
  try {
    return decode(toFields(JSON.parse(line)));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TypeError(`unexpected output ${line}: ${reason}`, { cause: error });
  }
}

/** Undefined for events of other versions of `panio`. Throws when the line is not an event. */
export function decodeEvent(line: string): PanioEvent | undefined {
  return parse(line, (fields) => {
    const type = text(fields, "type");
    return isEventType(type) ? DECODERS[type](fields) : undefined;
  });
}

/** `panio boards --json` prints the manifests as they are, without a `type`. */
export function decodeBoard(line: string): BoardSummary {
  return parse(line, (fields) => {
    const id = text(fields, "id");
    if (!isBoardId(id)) {
      throw new TypeError(`unknown board "${id}"`);
    }
    return {
      id,
      name: text(fields, "name"),
      mcu: text(fields, "mcu"),
      sramBytes: count(fields, "sramBytes"),
      flashBytes: count(fields, "flashBytes"),
    };
  });
}
