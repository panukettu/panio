//! Arduino Nano (ATmega328P): optiboot / ATmegaBOOT.

use std::io::{Read, Write};
use std::thread;
use std::time::Duration;

use serialport::{ClearBuffer, SerialPort};

use super::{load_hex, read_reply, serial_port_of, verify_pages, Flashed, AVR_PAGE_BYTES};
use crate::error::Error;
use crate::hex::Page;
use crate::protocol::{FlashRequest, Stage};
use crate::reporter::Reporter;
use crate::serial::{self, Port};

const STK_OK: u8 = 0x10;
const STK_INSYNC: u8 = 0x14;
const CRC_EOP: u8 = 0x20;
const GET_SYNC: u8 = 0x30;
const ENTER_PROGMODE: u8 = 0x50;
const LEAVE_PROGMODE: u8 = 0x51;
const LOAD_ADDRESS: u8 = 0x55;
const PROG_PAGE: u8 = 0x64;
const READ_PAGE: u8 = 0x74;
const READ_SIGN: u8 = 0x75;
const FLASH_MEMORY: u8 = b'F';

const ATMEGA328P: [u8; 3] = [0x1E, 0x95, 0x0F];
/// Leaves room for the 2 KiB bootloader shipped on older Nanos.
const APP_CAPACITY: u32 = 30_720;
/// Current optiboot, then the pre-2018 ATmegaBOOT.
const DEFAULT_BAUDS: [u32; 2] = [115_200, 57_600];

const SYNC_ATTEMPTS: usize = 5;
/// Longer than the LED flashes some bootloaders finish before answering.
const SYNC_TIMEOUT: Duration = Duration::from_millis(400);
const RESET_PULSE: Duration = Duration::from_millis(50);
const BOOT_TIME: Duration = Duration::from_millis(100);
const LATE_REPLIES: Duration = Duration::from_millis(20);
const REPLY_TIMEOUT: Duration = Duration::from_secs(1);

pub fn flash(request: &FlashRequest, reporter: &mut Reporter) -> Result<Flashed, Error> {
    let image = load_hex(&request.artifact, APP_CAPACITY)?;
    let name = serial_port_of(request)?;
    let mut port = connect(&name, request.baud, reporter)?;
    port.set_timeout(REPLY_TIMEOUT)?;
    program(&mut port, &image.pages(AVR_PAGE_BYTES), request.verify, reporter)?;
    Ok(Flashed { bytes: image.len(), port: name })
}

pub fn reset(name: &str) -> Result<(), Error> {
    let mut port = serial::open(name, DEFAULT_BAUDS[0], SYNC_TIMEOUT)?;
    Ok(pulse_reset(&mut port)?)
}

fn connect(name: &str, baud: Option<u32>, reporter: &mut Reporter) -> Result<Port, Error> {
    let bauds = baud.map_or(DEFAULT_BAUDS.to_vec(), |baud| vec![baud]);
    for baud in &bauds {
        let mut port = serial::open(name, *baud, SYNC_TIMEOUT)?;
        reporter.progress(Stage::Reset, "pulsing DTR", 1, 1);
        // Ports without modem lines rely on a manual reset; a missed reset surfaces as a sync error.
        let _ = pulse_reset(&mut port);
        reporter.progress(Stage::Connect, "syncing with bootloader", 0, 1);
        port.clear(ClearBuffer::Input)?;
        if sync(&mut port) {
            thread::sleep(LATE_REPLIES);
            port.clear(ClearBuffer::Input)?;
            reporter.progress(Stage::Connect, "syncing with bootloader", 1, 1);
            return Ok(port);
        }
    }
    Err(Error::SyncFailed(format!("no STK500v1 bootloader answered on {name} at {bauds:?} baud")))
}

/// The falling DTR edge reaches RESET through a series capacitor.
fn pulse_reset(port: &mut Port) -> std::io::Result<()> {
    serial::set_lines(port, false, false)?;
    thread::sleep(RESET_PULSE);
    serial::set_lines(port, true, true)?;
    thread::sleep(BOOT_TIME);
    Ok(())
}

fn sync(link: &mut (impl Read + Write)) -> bool {
    (0..SYNC_ATTEMPTS).any(|_| exchange(link, &[GET_SYNC], &mut [], "GET_SYNC").is_ok())
}

fn program(
    link: &mut (impl Read + Write),
    pages: &[Page],
    verify: bool,
    reporter: &mut Reporter,
) -> Result<(), Error> {
    let mut signature = [0; 3];
    exchange(link, &[READ_SIGN], &mut signature, "READ_SIGN")?;
    if signature != ATMEGA328P {
        return Err(Error::FlashFailed(format!("expected an ATmega328P, found {signature:02x?}")));
    }
    exchange(link, &[ENTER_PROGMODE], &mut [], "ENTER_PROGMODE")?;
    for (index, page) in pages.iter().enumerate() {
        reporter.progress(Stage::Write, "writing flash", index, pages.len());
        load_address(link, page.address)?;
        let mut command = page_command(PROG_PAGE, page.data.len());
        command.extend(&page.data);
        exchange(link, &command, &mut [], "PROG_PAGE")?;
    }
    reporter.progress(Stage::Write, "writing flash", 1, 1);
    if verify {
        verify_pages(pages, reporter, |page| {
            load_address(link, page.address)?;
            let mut data = vec![0; page.data.len()];
            exchange(link, &page_command(READ_PAGE, data.len()), &mut data, "READ_PAGE")?;
            Ok(data)
        })?;
    }
    exchange(link, &[LEAVE_PROGMODE], &mut [], "LEAVE_PROGMODE")
}

fn load_address(link: &mut (impl Read + Write), address: u32) -> Result<(), Error> {
    let [low, high] = ((address / 2) as u16).to_le_bytes();
    exchange(link, &[LOAD_ADDRESS, low, high], &mut [], "LOAD_ADDRESS")
}

fn page_command(command: u8, length: usize) -> Vec<u8> {
    let [high, low] = (length as u16).to_be_bytes();
    vec![command, high, low, FLASH_MEMORY]
}

fn exchange(
    link: &mut (impl Read + Write),
    command: &[u8],
    reply: &mut [u8],
    name: &str,
) -> Result<(), Error> {
    link.write_all(&[command, &[CRC_EOP]].concat())?;
    link.flush()?;
    expect(link, STK_INSYNC, name)?;
    read_reply(link, reply, name)?;
    expect(link, STK_OK, name)
}

fn expect(link: &mut impl Read, expected: u8, command: &str) -> Result<(), Error> {
    let mut reply = [0];
    read_reply(link, &mut reply, command)?;
    if reply[0] != expected {
        return Err(Error::FlashFailed(format!(
            "{command} answered {:#04x} instead of {expected:#04x}",
            reply[0]
        )));
    }
    Ok(())
}
