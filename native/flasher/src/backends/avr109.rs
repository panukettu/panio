//! Arduino Micro (ATmega32U4): Caterina bootloader, reached through a 1200-baud touch.

use std::io::{Read, Write};
use std::thread;
use std::time::{Duration, Instant};

use super::{load_hex, read_reply, serial_port_of, verify_pages, Flashed, AVR_PAGE_BYTES};
use crate::detect;
use crate::error::Error;
use crate::hex::Page;
use crate::protocol::{FlashRequest, PortKind, Stage};
use crate::reporter::Reporter;
use crate::serial::{self, Port};

const ACK: u8 = b'\r';
const FLASH_MEMORY: u8 = b'F';
/// Caterina sends the signature least significant byte first.
const ATMEGA32U4: [u8; 3] = [0x87, 0x95, 0x1E];
/// 32 KiB minus the 4 KiB Caterina boot section.
const APP_CAPACITY: u32 = 28_672;

const DEFAULT_BAUD: u32 = 57_600;
const REPLY_TIMEOUT: Duration = Duration::from_secs(1);
const BOOTLOADER_TIMEOUT: Duration = Duration::from_secs(10);
const OPEN_TIMEOUT: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(100);

pub fn flash(request: &FlashRequest, reporter: &mut Reporter) -> Result<Flashed, Error> {
    let image = load_hex(&request.artifact, APP_CAPACITY)?;
    let name = serial_port_of(request)?;
    let bootloader = enter_bootloader(&name, reporter)?;
    reporter.progress(Stage::Connect, "opening bootloader port", 0, 1);
    let mut port = open_when_ready(&bootloader, request.baud.unwrap_or(DEFAULT_BAUD))?;
    reporter.progress(Stage::Connect, "opening bootloader port", 1, 1);
    program(&mut port, &image.pages(AVR_PAGE_BYTES), request.verify, reporter)?;
    Ok(Flashed { bytes: image.len(), port: name })
}

/// Returns the bootloader's port, which usually has a different name than the sketch's.
fn enter_bootloader(name: &str, reporter: &mut Reporter) -> Result<String, Error> {
    if detect::is_caterina(name) {
        return Ok(name.to_owned());
    }
    let mut known = serial_names()?;
    reporter.progress(Stage::Reset, "waiting for bootloader port", 0, 1);
    serial::touch_1200(name)?;
    let deadline = Instant::now() + BOOTLOADER_TIMEOUT;
    while Instant::now() < deadline {
        thread::sleep(POLL_INTERVAL);
        let current = serial_names()?;
        let appeared = current.iter().find(|port| !known.contains(port));
        if let Some(port) =
            appeared.or_else(|| current.iter().find(|port| detect::is_caterina(port)))
        {
            reporter.progress(Stage::Reset, "waiting for bootloader port", 1, 1);
            return Ok(port.clone());
        }
        known = current;
    }
    Err(Error::SyncFailed(format!("no bootloader port appeared after resetting {name}")))
}

fn serial_names() -> Result<Vec<String>, Error> {
    let ports = detect::ports(None)?.into_iter();
    Ok(ports.filter(|port| port.kind == PortKind::Serial).map(|port| port.port).collect())
}

/// A freshly enumerated port can refuse access until the OS has finished setting it up.
fn open_when_ready(name: &str, baud: u32) -> Result<Port, Error> {
    let deadline = Instant::now() + OPEN_TIMEOUT;
    loop {
        match serial::open(name, baud, REPLY_TIMEOUT) {
            Err(_) if Instant::now() < deadline => thread::sleep(POLL_INTERVAL),
            result => return result,
        }
    }
}

fn program(
    link: &mut (impl Read + Write),
    pages: &[Page],
    verify: bool,
    reporter: &mut Reporter,
) -> Result<(), Error> {
    identify(link)?;
    acknowledge(link, b"P", "enter programming mode")?;
    for (index, page) in pages.iter().enumerate() {
        reporter.progress(Stage::Write, "writing flash", index, pages.len());
        set_address(link, page.address)?;
        let mut command = block_command(b'B', page.data.len());
        command.extend(&page.data);
        acknowledge(link, &command, "block write")?;
    }
    reporter.progress(Stage::Write, "writing flash", 1, 1);
    if verify {
        verify_pages(pages, reporter, |page| {
            set_address(link, page.address)?;
            let mut data = vec![0; page.data.len()];
            exchange(link, &block_command(b'g', data.len()), &mut data, "block read")?;
            Ok(data)
        })?;
    }
    acknowledge(link, b"L", "leave programming mode")?;
    acknowledge(link, b"E", "exit bootloader")
}

fn identify(link: &mut (impl Read + Write)) -> Result<(), Error> {
    let mut identifier = [0; 7];
    exchange(link, b"S", &mut identifier, "software identifier")
        .map_err(|error| Error::SyncFailed(format!("AVR109 bootloader: {error}")))?;
    let mut auto_increment = [0];
    exchange(link, b"a", &mut auto_increment, "auto-increment query")?;
    if auto_increment != *b"Y" {
        return Err(Error::SyncFailed("bootloader lacks AVR109 block support".to_owned()));
    }
    let mut signature = [0; 3];
    exchange(link, b"s", &mut signature, "signature")?;
    if signature != ATMEGA32U4 {
        return Err(Error::FlashFailed(format!("expected an ATmega32U4, found {signature:02x?}")));
    }
    Ok(())
}

fn set_address(link: &mut (impl Read + Write), address: u32) -> Result<(), Error> {
    let [high, low] = ((address / 2) as u16).to_be_bytes();
    acknowledge(link, &[b'A', high, low], "set address")
}

fn block_command(command: u8, length: usize) -> Vec<u8> {
    let [high, low] = (length as u16).to_be_bytes();
    vec![command, high, low, FLASH_MEMORY]
}

fn acknowledge(link: &mut (impl Read + Write), command: &[u8], name: &str) -> Result<(), Error> {
    let mut reply = [0];
    exchange(link, command, &mut reply, name)?;
    if reply != [ACK] {
        return Err(Error::FlashFailed(format!("{name} answered {:#04x}", reply[0])));
    }
    Ok(())
}

fn exchange(
    link: &mut (impl Read + Write),
    command: &[u8],
    reply: &mut [u8],
    name: &str,
) -> Result<(), Error> {
    link.write_all(command)?;
    link.flush()?;
    read_reply(link, reply, name)
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::io;

    use super::*;

    /// Behaves like Caterina.c: word addresses, block writes, unknown commands answered with '?'.
    struct Caterina {
        flash: Vec<u8>,
        address: usize,
        corrupt_reads: bool,
        exited: bool,
        replies: VecDeque<u8>,
    }

    impl Caterina {
        fn new() -> Self {
            let flash = vec![0xEE; APP_CAPACITY as usize];
            Self {
                flash,
                address: 0,
                corrupt_reads: false,
                exited: false,
                replies: VecDeque::new(),
            }
        }
    }

    impl Write for Caterina {
        fn write(&mut self, command: &[u8]) -> io::Result<usize> {
            match command {
                b"S" => self.replies.extend(b"CATERIN"),
                b"a" => self.replies.extend(b"Y"),
                b"s" => self.replies.extend(ATMEGA32U4),
                b"P" | b"L" => self.replies.push_back(ACK),
                b"E" => {
                    self.exited = true;
                    self.replies.push_back(ACK);
                }
                [b'A', high, low] => {
                    self.address = usize::from(u16::from_be_bytes([*high, *low])) * 2;
                    self.replies.push_back(ACK);
                }
                [b'B', high, low, b'F', data @ ..] => {
                    assert_eq!(data.len(), usize::from(u16::from_be_bytes([*high, *low])));
                    self.flash[self.address..][..data.len()].copy_from_slice(data);
                    self.replies.push_back(ACK);
                }
                [b'g', high, low, b'F'] => {
                    let length = usize::from(u16::from_be_bytes([*high, *low]));
                    let flip = u8::from(self.corrupt_reads);
                    let block = &self.flash[self.address..][..length];
                    self.replies.extend(block.iter().map(|byte| byte ^ flip));
                }
                _ => self.replies.push_back(b'?'),
            }
            Ok(command.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Read for Caterina {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.replies.is_empty() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            self.replies.read(buffer)
        }
    }

    fn pages() -> Vec<Page> {
        [0u32, 0x6F80]
            .map(|address| Page { address, data: (0..128).map(|i| i ^ address as u8).collect() })
            .into()
    }

    #[test]
    fn programs_pages_and_exits_the_bootloader() {
        let mut device = Caterina::new();
        program(&mut device, &pages(), true, &mut Reporter::new(|_| {})).unwrap();
        for page in pages() {
            assert_eq!(device.flash[page.address as usize..][..128], page.data);
        }
        assert_eq!(device.flash[128], 0xEE);
        assert!(device.exited);
    }

    #[test]
    fn reports_a_readback_mismatch() {
        let mut device = Caterina { corrupt_reads: true, ..Caterina::new() };
        let result = program(&mut device, &pages(), true, &mut Reporter::new(|_| {}));
        assert!(matches!(result, Err(Error::FlashFailed(_))));
        assert!(!device.exited);
    }
}
