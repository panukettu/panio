mod backends;
mod detect;
mod error;
mod hex;
mod input;
mod monitor;
mod protocol;
mod reporter;
mod serial;

use std::io::{self, Write};
use std::process::ExitCode;

use serde_json::{Map, Value};

use crate::error::Error;
use crate::input::Input;
use crate::protocol::{Command, Event};
use crate::reporter::Reporter;

const USAGE: &str = "usage: panio-flasher --ndjson | detect | flash | monitor | reset | version";
const EXIT_FAILED: u8 = 1;
const EXIT_USAGE: u8 = 2;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--ndjson"] {
        serve();
        return ExitCode::SUCCESS;
    }
    let command = match parse_args(&args) {
        Ok(command) => command,
        Err(error) => {
            finish(Err(error));
            return ExitCode::from(EXIT_USAGE);
        }
    };
    if finish(execute(command, &mut Input::from_stdin())) {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(EXIT_FAILED)
    }
}

fn serve() {
    let mut input = Input::from_stdin();
    while let Some(line) = input.next() {
        match line {
            // Nothing is running, e.g. the monitor ended on its own just before the stop arrived.
            Ok(Command::Stop) => {}
            Ok(command) => {
                finish(execute(command, &mut input));
            }
            Err(error) => {
                finish(Err(error));
            }
        }
    }
}

fn execute(command: Command, input: &mut Input) -> Result<(), Error> {
    let mut reporter = Reporter::new(write_event);
    match command {
        Command::Detect(request) => {
            let ports = detect::ports(request.board)?;
            reporter.emit(Event::Ports { ports });
            Ok(())
        }
        Command::Flash(request) => backends::flash(&request, &mut reporter),
        Command::Monitor(request) => monitor::run(&request, input, &mut reporter),
        Command::Reset(request) => backends::reset(&request, &mut reporter),
        Command::Version => {
            reporter.emit(Event::Version { version: env!("CARGO_PKG_VERSION").to_owned() });
            Ok(())
        }
        Command::Stop => Err(Error::Protocol("stop is only accepted on stdin".to_owned())),
    }
}

/// Terminates a command with its optional `error` and mandatory `done` event.
fn finish(result: Result<(), Error>) -> bool {
    let ok = result.is_ok();
    if let Err(error) = result {
        write_event(Event::Error { code: error.code(), message: error.to_string() });
    }
    write_event(Event::Done { ok });
    ok
}

fn write_event(event: Event) {
    let mut line = serde_json::to_vec(&event).expect("events contain only plain data");
    line.push(b'\n');
    let mut stdout = io::stdout().lock();
    if stdout.write_all(&line).and_then(|()| stdout.flush()).is_err() {
        // The host process is gone, so nobody is left to report to.
        std::process::exit(i32::from(EXIT_FAILED));
    }
}

/// Subcommand flags map 1:1 onto the JSON command fields, so both share one validator.
fn parse_args(args: &[String]) -> Result<Command, Error> {
    let (name, flags) = args.split_first().ok_or_else(|| Error::Protocol(USAGE.to_owned()))?;
    let mut fields = Map::new();
    fields.insert("cmd".to_owned(), Value::from(name.as_str()));
    let mut flags = flags.iter();
    while let Some(flag) = flags.next() {
        let key = flag
            .strip_prefix("--")
            .ok_or_else(|| Error::Protocol(format!("unexpected argument {flag}")))?;
        let (key, value) = match key {
            "verify" | "reconnect" => (key, Value::Bool(true)),
            "no-verify" => ("verify", Value::Bool(false)),
            "no-reconnect" => ("reconnect", Value::Bool(false)),
            _ => flag_value(key, flags.next())?,
        };
        fields.insert(key.to_owned(), value);
    }
    serde_json::from_value(Value::Object(fields))
        .map_err(|error| Error::Protocol(error.to_string()))
}

fn flag_value<'a>(key: &'a str, raw: Option<&String>) -> Result<(&'a str, Value), Error> {
    let raw = raw.ok_or_else(|| Error::Protocol(format!("--{key} needs a value")))?;
    let field = match key {
        "baud" => "baud",
        "flash-bytes" => "flashBytes",
        _ => return Ok((key, Value::from(raw.as_str()))),
    };
    let number = raw
        .parse::<u32>()
        .map_err(|_| Error::Protocol(format!("--{key} expects a number, got {raw}")))?;
    Ok((field, Value::from(number)))
}
