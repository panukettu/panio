//! Drives the real binary over stdio against pseudo-terminals standing in for boards.
#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Output, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use serialport::{SerialPort, TTYPort};

const BINARY: &str = env!("CARGO_BIN_EXE_panio-flasher");
/// macOS pseudo-terminals reject every other rate.
const PTY_BAUD: u32 = if cfg!(target_os = "macos") { 0 } else { 115_200 };
/// 16 bytes at 0 and 2 bytes at 0x80, so two flash pages.
const HEX: &str = ":100000000C945C000C946E000C946E000C946E00CA\n:0200800011224B\n:00000001FF\n";

const EVENT_TIMEOUT: Duration = Duration::from_secs(10);

/// Held while creating a pty or a child: a child that inherits a pty would keep it connected.
static SPAWN: Mutex<()> = Mutex::new(());

struct Flasher {
    child: Child,
    stdin: ChildStdin,
    stdout: Receiver<String>,
}

impl Flasher {
    fn spawn() -> Self {
        let mut child = spawn(Command::new(BINARY).arg("--ndjson").stdin(Stdio::piped()));
        let stdin = child.stdin.take().unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let (sender, stdout) = mpsc::channel();
        thread::spawn(move || lines.map_while(Result::ok).try_for_each(|line| sender.send(line)));
        Self { child, stdin, stdout }
    }

    fn send(&mut self, line: &str) {
        writeln!(self.stdin, "{line}").unwrap();
    }

    fn monitor(&mut self, port: &str, reconnect: bool) {
        let command =
            json!({"cmd": "monitor", "port": port, "baud": PTY_BAUD, "reconnect": reconnect});
        self.send(&command.to_string());
    }

    fn event(&mut self) -> Value {
        let line = self.stdout.recv_timeout(EVENT_TIMEOUT).expect("flasher went quiet");
        serde_json::from_str(&line).unwrap()
    }

    fn expect_state(&mut self, port: &str, connected: bool) {
        let expected = json!({"type": "serial_state", "connected": connected, "port": port});
        assert_eq!(self.event(), expected);
    }

    fn expect_line(&mut self, text: &str) {
        let event = self.event();
        assert_eq!((&event["type"], &event["line"]), (&json!("serial_data"), &json!(text)));
        assert!(event["timestampMs"].as_u64().unwrap() > 1_700_000_000_000);
    }

    fn expect_done(&mut self, ok: bool) {
        assert_eq!(self.event(), json!({"type": "done", "ok": ok}));
    }
}

fn spawn(command: &mut Command) -> Child {
    let _guard = SPAWN.lock().unwrap();
    command.stdout(Stdio::piped()).spawn().unwrap()
}

fn run(command: &mut Command) -> Output {
    spawn(command.stdin(Stdio::null())).wait_with_output().unwrap()
}

fn pty() -> (TTYPort, TTYPort, String) {
    let _guard = SPAWN.lock().unwrap();
    let (mut master, slave) = TTYPort::pair().unwrap();
    for port in [&master, &slave] {
        // SAFETY: sets a flag on a descriptor owned by `port`.
        assert_eq!(unsafe { libc::fcntl(port.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) }, 0);
    }
    master.set_timeout(Duration::from_secs(1)).unwrap();
    let name = slave.name().unwrap();
    (master, slave, name)
}

fn scratch(name: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = fs::remove_file(&path);
    path
}

fn read_bytes(link: &mut TTYPort, length: usize) -> Vec<u8> {
    let mut bytes = vec![0; length];
    link.read_exact(&mut bytes).unwrap();
    bytes
}

/// Optiboot on an ATmega328P. Returns its flash once the host leaves or goes quiet.
fn bootloader(link: &mut TTYPort, broken_bits: u8) -> Vec<u8> {
    let mut flash = vec![0xFF; 0x8000];
    let mut address = 0;
    let mut command = [0];
    while link.read_exact(&mut command).is_ok() {
        let mut reply = Vec::new();
        match command[0] {
            b'U' => {
                let word = read_bytes(link, 2);
                address = 2 * usize::from(u16::from_le_bytes([word[0], word[1]]));
            }
            b'd' => {
                let length = usize::from(read_bytes(link, 3)[1]);
                flash[address..address + length].copy_from_slice(&read_bytes(link, length));
                flash[address] ^= broken_bits;
            }
            b't' => {
                let length = usize::from(read_bytes(link, 3)[1]);
                reply = flash[address..address + length].to_vec();
            }
            b'u' => reply = vec![0x1E, 0x95, 0x0F],
            _ => {}
        }
        assert_eq!(read_bytes(link, 1), [0x20]);
        link.write_all(&[&[0x14], &reply[..], &[0x10]].concat()).unwrap();
        if command[0] == b'Q' {
            break;
        }
    }
    flash
}

fn flash_nano(artifact: &Path, broken_bits: u8) -> (Output, Vec<u8>, String) {
    fs::write(artifact, HEX).unwrap();
    let (mut master, _slave, port) = pty();
    let mut command = Command::new(BINARY);
    command.args(["flash", "--board", "arduino-nano", "--protocol", "stk500v1"]);
    command.args(["--port", &port, "--baud", &PTY_BAUD.to_string(), "--artifact"]).arg(artifact);
    thread::scope(|scope| {
        let board = scope.spawn(|| bootloader(&mut master, broken_bits));
        let output = run(&mut command);
        (output, board.join().unwrap(), port)
    })
}

fn events(output: &Output) -> Vec<Value> {
    output.stdout.lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect()
}

#[test]
fn flashes_and_verifies_a_nano() {
    let (output, flash, port) = flash_nano(&scratch("nano.hex"), 0);
    let events = events(&output);
    assert!(output.status.success(), "{events:?}");
    assert_eq!(flash[..4], [0x0C, 0x94, 0x5C, 0x00]);
    assert_eq!(flash[0x7F..0x83], [0xFF, 0x11, 0x22, 0xFF]);

    let mut stages: Vec<&str> = events.iter().filter_map(|event| event["stage"].as_str()).collect();
    stages.dedup();
    assert_eq!(stages, ["reset", "connect", "write", "verify"]);
    let [.., complete, done] = events.as_slice() else { panic!("{events:?}") };
    assert_eq!(complete["type"], "flash_complete");
    assert_eq!((&complete["bytes"], &complete["port"]), (&json!(18), &json!(port)));
    assert!(complete["durationMs"].is_u64());
    assert_eq!(done, &json!({"type": "done", "ok": true}));
}

#[test]
fn reports_flash_that_reads_back_differently() {
    let (output, _, _) = flash_nano(&scratch("broken.hex"), 0x01);
    let events = events(&output);
    assert_eq!(output.status.code(), Some(1));
    let [.., error, done] = events.as_slice() else { panic!("{events:?}") };
    let message = "verify mismatch in page 0x0000";
    assert_eq!(error, &json!({"type": "error", "code": "FLASH_FAILED", "message": message}));
    assert_eq!(done, &json!({"type": "done", "ok": false}));
}

#[test]
fn monitors_lines_until_stopped_and_keeps_serving() {
    let (mut master, _slave, port) = pty();
    let mut flasher = Flasher::spawn();
    flasher.monitor(&port, true);
    flasher.expect_state(&port, true);
    master.write_all(b"temp=21\r\n\nhalf ").unwrap();
    flasher.expect_line("temp=21");
    flasher.expect_line("");
    master.write_all(b"line\ntail").unwrap();
    flasher.expect_line("half line");
    thread::sleep(Duration::from_millis(200));
    flasher.send(r#"{"cmd":"version"}"#);
    flasher.send(r#"{"cmd":"stop"}"#);
    flasher.expect_line("tail");
    flasher.expect_state(&port, false);
    flasher.expect_done(true);
    assert_eq!(flasher.event(), json!({"type": "version", "version": "0.1.0"}));
    flasher.expect_done(true);
}

#[test]
fn reconnects_when_the_board_comes_back() {
    let link = scratch("board");
    let port = link.to_str().unwrap();
    let (master, slave, name) = pty();
    symlink(name, &link).unwrap();
    let mut flasher = Flasher::spawn();
    flasher.monitor(port, true);
    flasher.expect_state(port, true);

    fs::remove_file(&link).unwrap();
    drop((master, slave));
    flasher.expect_state(port, false);

    let (mut master, _slave, name) = pty();
    symlink(name, &link).unwrap();
    flasher.expect_state(port, true);
    master.write_all(b"rebooted\n").unwrap();
    flasher.expect_line("rebooted");
}

#[test]
fn disconnect_ends_a_monitor_without_reconnect() {
    let (master, slave, port) = pty();
    let mut flasher = Flasher::spawn();
    flasher.monitor(&port, false);
    flasher.expect_state(&port, true);
    drop((master, slave));
    flasher.expect_state(&port, false);
    flasher.expect_done(true);
}

#[test]
fn closing_stdin_ends_the_monitor_and_the_process() {
    let (_master, _slave, port) = pty();
    let Flasher { mut child, mut stdin, stdout } = Flasher::spawn();
    writeln!(stdin, "{}", json!({"cmd": "monitor", "port": port, "baud": PTY_BAUD})).unwrap();
    assert!(stdout.recv_timeout(EVENT_TIMEOUT).unwrap().contains("serial_state"));
    drop(stdin);
    assert_eq!(stdout.iter().last().unwrap(), r#"{"type":"done","ok":true}"#);
    assert!(child.wait().unwrap().success());
}

#[test]
fn answers_every_bad_command_and_stays_alive() {
    let mut flasher = Flasher::spawn();
    let cases = [
        ("not json", "PROTOCOL_ERROR"),
        (r#"{"cmd":"explode"}"#, "PROTOCOL_ERROR"),
        (r#"{"cmd":"monitor","port":"/dev/null","speed":9600}"#, "PROTOCOL_ERROR"),
        (
            r#"{"cmd":"flash","board":"pico","protocol":"stk500v1","artifact":"/x"}"#,
            "PROTOCOL_ERROR",
        ),
        (
            r#"{"cmd":"flash","board":"pico","protocol":"uf2-picoboot","artifact":"/missing"}"#,
            "INVALID_ARTIFACT",
        ),
        (r#"{"cmd":"reset","protocol":"espflash","port":"/dev/missing"}"#, "PORT_NOT_FOUND"),
        (
            r#"{"cmd":"monitor","port":"/dev/missing","baud":null,"reconnect":false}"#,
            "PORT_NOT_FOUND",
        ),
    ];
    for (command, code) in cases {
        flasher.send(command);
        let error = flasher.event();
        assert_eq!(error["code"], code, "{command}: {error}");
        flasher.expect_done(false);
    }
    flasher.send(r#"{"cmd":"stop"}"#);
    flasher.send(r#"{"cmd":"detect","board":"pico"}"#);
    let ports = flasher.event();
    assert!(ports["type"] == "ports" && ports["ports"].is_array(), "{ports}");
    flasher.expect_done(true);
}

#[test]
fn usage_errors_exit_with_2() {
    for arguments in [&[][..], &["explode"], &["monitor"], &["monitor", "--port"]] {
        let output = run(Command::new(BINARY).args(arguments));
        assert_eq!(output.status.code(), Some(2), "{arguments:?}");
        assert_eq!(events(&output)[0]["code"], "PROTOCOL_ERROR");
    }
}
