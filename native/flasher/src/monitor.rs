use std::io::{self, Read};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serialport::SerialPort;

use crate::detect;
use crate::error::Error;
use crate::input::Input;
use crate::protocol::{Event, MonitorRequest};
use crate::reporter::Reporter;
use crate::serial::{self, Port};

const DEFAULT_BAUD: u32 = 115_200;
const READ_TIMEOUT: Duration = Duration::from_millis(50);
const RECONNECT_INTERVAL: Duration = Duration::from_millis(250);
const MAX_LINE_BYTES: usize = 4096;

#[derive(PartialEq)]
enum StreamEnd {
    Stopped,
    Disconnected,
}

/// Streams until a stop request, stdin EOF, or (without `reconnect`) a disconnect.
pub fn run(
    request: &MonitorRequest,
    input: &mut Input,
    reporter: &mut Reporter,
) -> Result<(), Error> {
    let mut announced = false;
    loop {
        match open(request) {
            Ok(mut port) => {
                reporter.emit(state(request, true));
                let end = stream(&mut port, input, reporter);
                drop(port);
                reporter.emit(state(request, false));
                announced = true;
                if end == StreamEnd::Stopped || !request.reconnect {
                    return Ok(());
                }
            }
            // A returning device can be briefly inaccessible, so later open failures are retried.
            Err(error) if !request.reconnect => return Err(error),
            Err(error @ Error::OpenFailed(_)) if !announced => return Err(error),
            Err(_) if !announced => {
                reporter.emit(state(request, false));
                announced = true;
            }
            Err(_) => {}
        }
        if input.stop_within(RECONNECT_INTERVAL) {
            return Ok(());
        }
    }
}

fn open(request: &MonitorRequest) -> Result<Port, Error> {
    let mut port = serial::open(&request.port, request.baud.unwrap_or(DEFAULT_BAUD), READ_TIMEOUT)?;
    if detect::usb_id(&request.port).is_some_and(detect::waits_for_dtr) {
        port.write_data_terminal_ready(true)?;
    }
    Ok(port)
}

fn stream(port: &mut Port, input: &mut Input, reporter: &mut Reporter) -> StreamEnd {
    let mut lines = LineBuffer::default();
    let mut chunk = [0; 1024];
    let end = loop {
        if input.stop_within(Duration::ZERO) {
            break StreamEnd::Stopped;
        }
        match port.read(&mut chunk) {
            Ok(0) => break StreamEnd::Disconnected,
            Ok(count) => lines.push(&chunk[..count], reporter),
            Err(error)
                if matches!(error.kind(), io::ErrorKind::TimedOut | io::ErrorKind::Interrupted) => {
            }
            Err(_) => break StreamEnd::Disconnected,
        }
    };
    lines.flush_partial(reporter);
    end
}

fn state(request: &MonitorRequest, connected: bool) -> Event {
    Event::SerialState { connected, port: request.port.clone() }
}

#[derive(Default)]
struct LineBuffer {
    pending: Vec<u8>,
}

impl LineBuffer {
    fn push(&mut self, bytes: &[u8], reporter: &mut Reporter) {
        for &byte in bytes {
            if byte == b'\n' {
                self.emit(reporter);
                continue;
            }
            self.pending.push(byte);
            if self.pending.len() == MAX_LINE_BYTES {
                self.emit(reporter);
            }
        }
    }

    fn flush_partial(&mut self, reporter: &mut Reporter) {
        if !self.pending.is_empty() {
            self.emit(reporter);
        }
    }

    fn emit(&mut self, reporter: &mut Reporter) {
        let line = self.pending.strip_suffix(b"\r").unwrap_or(&self.pending);
        let line = String::from_utf8_lossy(line).into_owned();
        self.pending.clear();
        reporter.emit(Event::SerialData { timestamp_ms: now_ms(), line });
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64)
}
