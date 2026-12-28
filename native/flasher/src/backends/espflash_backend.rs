//! ESP32 family ROM bootloader serial protocol without a RAM stub.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use serialport::{ClearBuffer, SerialPort};

use super::{read_artifact, serial_port_of, Flashed};
use crate::detect;
use crate::error::Error;
use crate::protocol::{FlashRequest, Stage};
use crate::reporter::Reporter;
use crate::serial::{self, Port};

const FLASH_BEGIN: u8 = 0x02;
const FLASH_DATA: u8 = 0x03;
const FLASH_END: u8 = 0x04;
const SYNC: u8 = 0x08;
const WRITE_REG: u8 = 0x09;
const READ_REG: u8 = 0x0A;
const SPI_SET_PARAMS: u8 = 0x0B;
const SPI_ATTACH: u8 = 0x0D;
const CHANGE_BAUDRATE: u8 = 0x0F;
const SPI_FLASH_MD5: u8 = 0x13;
const GET_SECURITY_INFO: u8 = 0x14;

const ROM_BAUD: u32 = 115_200;
const ROM_WRITE_LIMIT: u32 = 16 << 20;
const DEFAULT_BAUD: u32 = 460_800;
const BLOCK_BYTES: usize = 0x400;
const ERASED: u8 = 0xFF;
const IMAGE_MAGIC: u8 = 0xE9;
const IMAGE_CHIP_ID_OFFSET: usize = 12;
const CHIP_MAGIC_REG: u32 = 0x4000_1000;
const UART_CLKDIV: u32 = 0x6000_0014;
const WDT_KEY: u32 = 0x50D8_3AA1;

const READ_SLICE: Duration = Duration::from_millis(20);
const SYNC_TIMEOUT: Duration = Duration::from_millis(100);
const REPLY_TIMEOUT: Duration = Duration::from_secs(3);
const ERASE_SECONDS_PER_MB: u64 = 40;
const MD5_SECONDS_PER_MB: u64 = 8;
const SYNC_ATTEMPTS: usize = 5;
/// How long IO0 is held low after reset; boards with a large EN capacitor need the longer one.
const BOOT_HOLDS: [Duration; 4] = [
    Duration::from_millis(50),
    Duration::from_millis(550),
    Duration::from_millis(50),
    Duration::from_millis(550),
];

pub struct EspChip {
    name: &'static str,
    chip_id: u16,
    flash_bytes: u32,
    bootloader_offset: usize,
    magic: Option<u32>,
    four_word_flash_begin: bool,
    watchdog: Watchdog,
    /// Register whose bit 0 keeps the chip in download mode across resets.
    force_download: Option<u32>,
    /// Register holding the crystal frequency (MHz, bits 24..31) the ROM assumes.
    assumed_crystal: Option<u32>,
}

impl EspChip {
    fn has_bootloader(&self, image: &[u8]) -> bool {
        let header = image.get(self.bootloader_offset..).unwrap_or_default();
        let id = header.get(IMAGE_CHIP_ID_OFFSET..IMAGE_CHIP_ID_OFFSET + 2);
        header.first() == Some(&IMAGE_MAGIC) && id == Some(&self.chip_id.to_le_bytes()[..])
    }

    fn with_flash_bytes(self, bytes: Option<u32>) -> Result<Self, Error> {
        let flash_bytes = bytes.unwrap_or(self.flash_bytes);
        if !flash_bytes.is_power_of_two() || !(1 << 20..=128 << 20).contains(&flash_bytes) {
            return Err(Error::Protocol(format!(
                "flashBytes must be a power of two from 1 to 128 MiB, got {flash_bytes} bytes"
            )));
        }
        Ok(Self { flash_bytes, ..self })
    }
}

struct Watchdog {
    rtc: WatchdogRegisters,
    timg0: Option<WatchdogRegisters>,
    super_wdt: Option<SuperWatchdog>,
}

struct WatchdogRegisters {
    config: u32,
    protect: u32,
}

struct SuperWatchdog {
    config: u32,
    protect: u32,
    key: u32,
    auto_feed: u32,
}

const LP_WATCHDOG: Watchdog = Watchdog {
    rtc: WatchdogRegisters { config: 0x600B_1C00, protect: 0x600B_1C18 },
    timg0: None,
    super_wdt: Some(SuperWatchdog {
        config: 0x600B_1C1C,
        protect: 0x600B_1C20,
        key: WDT_KEY,
        auto_feed: 1 << 18,
    }),
};

pub const ESP32: EspChip = EspChip {
    name: "ESP32",
    chip_id: 0,
    flash_bytes: 4 << 20,
    bootloader_offset: 0x1000,
    magic: Some(0x00F0_1D83),
    four_word_flash_begin: true,
    watchdog: Watchdog {
        rtc: WatchdogRegisters { config: 0x3FF4_808C, protect: 0x3FF4_80A4 },
        timg0: Some(WatchdogRegisters { config: 0x3FF5_F048, protect: 0x3FF5_F064 }),
        super_wdt: None,
    },
    force_download: None,
    assumed_crystal: None,
};

pub const ESP32_8M: EspChip = EspChip { flash_bytes: 8 << 20, ..ESP32 };

pub const ESP32_S3: EspChip = EspChip {
    name: "ESP32-S3",
    chip_id: 9,
    flash_bytes: 8 << 20,
    bootloader_offset: 0,
    magic: None,
    four_word_flash_begin: false,
    watchdog: Watchdog {
        rtc: WatchdogRegisters { config: 0x6000_8098, protect: 0x6000_80B0 },
        timg0: None,
        super_wdt: Some(SuperWatchdog {
            config: 0x6000_80B4,
            protect: 0x6000_80B8,
            key: 0x8F1D_312A,
            auto_feed: 1 << 31,
        }),
    },
    force_download: Some(0x6000_812C),
    assumed_crystal: None,
};

pub const ESP32_S3_4M: EspChip = EspChip { flash_bytes: 4 << 20, ..ESP32_S3 };
pub const ESP32_S3_N16R8: EspChip = EspChip { flash_bytes: 16 << 20, ..ESP32_S3 };

pub const ESP32_C3: EspChip = EspChip {
    name: "ESP32-C3",
    chip_id: 5,
    flash_bytes: 4 << 20,
    bootloader_offset: 0,
    magic: None,
    four_word_flash_begin: false,
    watchdog: Watchdog {
        rtc: WatchdogRegisters { config: 0x6000_8090, protect: 0x6000_80A8 },
        timg0: None,
        super_wdt: Some(SuperWatchdog {
            config: 0x6000_80AC,
            protect: 0x6000_80B0,
            key: 0x8F1D_312A,
            auto_feed: 1 << 31,
        }),
    },
    force_download: None,
    assumed_crystal: None,
};

pub const ESP32_C6: EspChip = EspChip {
    name: "ESP32-C6",
    chip_id: 13,
    flash_bytes: 4 << 20,
    bootloader_offset: 0,
    magic: None,
    four_word_flash_begin: false,
    watchdog: LP_WATCHDOG,
    force_download: None,
    assumed_crystal: None,
};

pub const ESP32_C5: EspChip = EspChip {
    name: "ESP32-C5",
    chip_id: 23,
    flash_bytes: 4 << 20,
    bootloader_offset: 0x2000,
    magic: None,
    four_word_flash_begin: false,
    watchdog: LP_WATCHDOG,
    force_download: None,
    assumed_crystal: Some(0x6009_6110),
};

pub fn flash(
    chip: EspChip,
    request: &FlashRequest,
    reporter: &mut Reporter,
) -> Result<Flashed, Error> {
    let chip = &chip.with_flash_bytes(request.flash_bytes)?;
    let image = load_image(chip, &request.artifact)?;
    let name = serial_port_of(request)?;
    let usb_jtag = detect::usb_id(&name) == Some(detect::ESP_USB_JTAG);
    let mut rom = connect(&name, usb_jtag, reporter)?;
    rom.expect_chip(chip)?;
    rom.silence_watchdogs(&chip.watchdog)?;
    if !usb_jtag {
        rom.raise_baud(chip, request.baud.unwrap_or(DEFAULT_BAUD))?;
    }
    rom.write_image(chip, &image, reporter)?;
    if request.verify {
        rom.verify_image(&image, reporter)?;
    }
    rom.run_application(chip)?;
    Ok(Flashed { bytes: image.len(), port: name })
}

pub fn reset(name: &str) -> Result<(), Error> {
    let mut port = serial::open(name, ROM_BAUD, READ_SLICE)?;
    Ok(hard_reset(&mut port)?)
}

/// The artifact is a merged image (bootloader, partition table, application) for offset 0.
fn load_image(chip: &EspChip, path: &Path) -> Result<Vec<u8>, Error> {
    let mut image = read_artifact(path)?;
    if !chip.has_bootloader(&image) {
        return Err(Error::InvalidArtifact(format!(
            "{} has no {} bootloader at offset {:#x}",
            path.display(),
            chip.name,
            chip.bootloader_offset
        )));
    }
    image.resize(image.len().next_multiple_of(4), ERASED);
    let limit = chip.flash_bytes.min(ROM_WRITE_LIMIT);
    if image.len() > limit as usize {
        let reason = if limit < chip.flash_bytes { "ROM write limit is" } else { "flash holds" };
        return Err(Error::InvalidArtifact(format!(
            "image is {} bytes, {reason} {limit}",
            image.len()
        )));
    }
    Ok(image)
}

fn connect(name: &str, usb_jtag: bool, reporter: &mut Reporter) -> Result<Rom<Port>, Error> {
    reporter.progress(Stage::Reset, "resetting into download mode", 0, 1);
    let mut opened = Some(serial::open(name, ROM_BAUD, READ_SLICE)?);
    for hold in BOOT_HOLDS {
        // USB-JTAG chips can re-enumerate during a reset, so every retry reopens the port.
        let port = opened.take().map_or_else(|| serial::open(name, ROM_BAUD, READ_SLICE), Ok);
        let Ok(mut port) = port else {
            thread::sleep(BOOT_HOLDS[1]);
            continue;
        };
        if enter_download_mode(&mut port, usb_jtag, hold).is_err() {
            continue;
        }
        reporter.progress(Stage::Reset, "resetting into download mode", 1, 1);
        reporter.progress(Stage::Connect, "syncing with ROM bootloader", 0, 1);
        let mut rom = Rom::new(port);
        for _ in 0..SYNC_ATTEMPTS {
            rom.discard_input()?;
            if rom.sync().is_ok() {
                reporter.progress(Stage::Connect, "syncing with ROM bootloader", 1, 1);
                return Ok(rom);
            }
            thread::sleep(BOOT_HOLDS[0]);
        }
    }
    Err(Error::SyncFailed(format!(
        "no ROM bootloader answered on {name}; hold BOOT, tap RESET and retry"
    )))
}

/// On UART bridges DTR pulls IO0 low and RTS pulls EN low, unless both are asserted.
fn enter_download_mode(port: &mut Port, usb_jtag: bool, hold: Duration) -> io::Result<()> {
    const SETTLE: Duration = Duration::from_millis(100);
    serial::set_lines(port, false, false)?;
    if usb_jtag {
        thread::sleep(SETTLE);
        serial::set_lines(port, true, false)?;
        thread::sleep(SETTLE);
        // Passing through (false, false) here would clear the pending download request.
        serial::set_lines(port, true, true)?;
        serial::set_lines(port, false, true)?;
        thread::sleep(SETTLE);
    } else {
        serial::set_lines(port, true, true)?;
        serial::set_lines(port, false, true)?;
        thread::sleep(SETTLE);
        serial::set_lines(port, true, false)?;
        thread::sleep(hold);
    }
    serial::set_lines(port, false, false)
}

fn hard_reset(port: &mut Port) -> io::Result<()> {
    const HOLD: Duration = Duration::from_millis(200);
    // USB-JTAG chips latch download mode from DTR; (false, false) clears it.
    serial::set_lines(port, false, false)?;
    serial::set_lines(port, false, true)?;
    thread::sleep(HOLD);
    serial::set_lines(port, false, false)?;
    thread::sleep(HOLD);
    Ok(())
}

struct Rom<L> {
    link: L,
    slip: SlipDecoder,
}

struct Request<'a> {
    name: &'static str,
    op: u8,
    data: &'a [u8],
    checksum: u32,
    reply_bytes: usize,
    timeout: Duration,
}

impl<'a> Request<'a> {
    fn new(name: &'static str, op: u8, data: &'a [u8]) -> Self {
        Self { name, op, data, checksum: 0, reply_bytes: 0, timeout: REPLY_TIMEOUT }
    }
}

struct Reply {
    value: u32,
    data: Vec<u8>,
}

impl Rom<Port> {
    fn discard_input(&mut self) -> Result<(), Error> {
        self.link.clear(ClearBuffer::Input)?;
        self.slip = SlipDecoder::default();
        Ok(())
    }

    fn raise_baud(&mut self, chip: &EspChip, baud: u32) -> Result<(), Error> {
        if baud == ROM_BAUD {
            return Ok(());
        }
        let requested = match chip.assumed_crystal {
            Some(register) => self.compensate_crystal(register, baud)?,
            None => baud,
        };
        self.command(Request::new("CHANGE_BAUDRATE", CHANGE_BAUDRATE, &words(&[requested, 0])))?;
        self.link.set_baud_rate(baud)?;
        thread::sleep(Duration::from_millis(50));
        self.discard_input()
    }

    /// Some ESP32-C5 ROMs compute dividers for a 40 MHz crystal on 48 MHz boards or vice versa.
    fn compensate_crystal(&mut self, register: u32, baud: u32) -> Result<u32, Error> {
        let assumed = (self.read_register(register)? >> 24) & 0x7F;
        let divider = self.read_register(UART_CLKDIV)? & 0xF_FFFF;
        let actual = if u64::from(ROM_BAUD) * u64::from(divider) > 45_000_000 { 48 } else { 40 };
        Ok(match (assumed, actual) {
            (40, 48) => baud / 48 * 40,
            (48, 40) => baud / 40 * 48,
            _ => baud,
        })
    }

    fn run_application(&mut self, chip: &EspChip) -> Result<(), Error> {
        if let Some(register) = chip.force_download {
            self.command(Request::new("WRITE_REG", WRITE_REG, &words(&[register, 0, 1, 0])))?;
        }
        // FLASH_END(0) reboots, possibly before replying and, on USB-JTAG, re-enumerating the port.
        // The line reset then re-samples the boot strap; either one leaves the application running.
        let _ = self.command(Request {
            timeout: SYNC_TIMEOUT,
            ..Request::new("FLASH_END", FLASH_END, &words(&[0]))
        });
        let _ = hard_reset(&mut self.link);
        Ok(())
    }
}

impl<L: Read + Write> Rom<L> {
    fn new(link: L) -> Self {
        Self { link, slip: SlipDecoder::default() }
    }

    fn sync(&mut self) -> Result<(), Error> {
        let mut data = vec![0x07, 0x07, 0x12, 0x20];
        data.resize(36, 0x55);
        self.command(Request { timeout: SYNC_TIMEOUT, ..Request::new("SYNC", SYNC, &data) })?;
        // The ROM answers each SYNC eight times.
        for _ in 0..7 {
            if self.next_frame(Instant::now() + SYNC_TIMEOUT)?.is_none() {
                break;
            }
        }
        Ok(())
    }

    fn expect_chip(&mut self, chip: &EspChip) -> Result<(), Error> {
        if let Some(expected) = chip.magic {
            let magic = self.read_register(CHIP_MAGIC_REG)?;
            if magic != expected {
                return Err(Error::FlashFailed(format!(
                    "connected chip has magic {magic:#010x}, expected {expected:#010x} ({})",
                    chip.name
                )));
            }
            return Ok(());
        }
        let info = self.command(Request {
            reply_bytes: 20,
            ..Request::new("GET_SECURITY_INFO", GET_SECURITY_INFO, &[])
        })?;
        let id = word(&info.data[12..]);
        if id != u32::from(chip.chip_id) {
            return Err(Error::FlashFailed(format!(
                "connected chip has id {id}, expected {} ({})",
                chip.chip_id, chip.name
            )));
        }
        Ok(())
    }

    fn disable_watchdog(&mut self, registers: &WatchdogRegisters) -> Result<(), Error> {
        self.write_register(registers.protect, WDT_KEY)?;
        self.write_register(registers.config, 0)?;
        self.write_register(registers.protect, 0)
    }

    fn silence_watchdogs(&mut self, watchdog: &Watchdog) -> Result<(), Error> {
        self.disable_watchdog(&watchdog.rtc)?;
        if let Some(timg0) = &watchdog.timg0 {
            self.disable_watchdog(timg0)?;
        }
        if let Some(swd) = &watchdog.super_wdt {
            self.write_register(swd.protect, swd.key)?;
            let config = self.read_register(swd.config)?;
            self.write_register(swd.config, config | swd.auto_feed)?;
            self.write_register(swd.protect, 0)?;
        }
        Ok(())
    }

    fn write_image(
        &mut self,
        chip: &EspChip,
        image: &[u8],
        reporter: &mut Reporter,
    ) -> Result<(), Error> {
        let blocks = image.len().div_ceil(BLOCK_BYTES);
        self.command(Request::new("SPI_ATTACH", SPI_ATTACH, &[0; 8]))?;
        let geometry = words(&[0, chip.flash_bytes, 0x1_0000, 0x1000, 0x100, 0xFFFF]);
        self.command(Request::new("SPI_SET_PARAMS", SPI_SET_PARAMS, &geometry))?;

        reporter.progress(Stage::Erase, "erasing flash", 0, 1);
        let params = [image.len() as u32, blocks as u32, BLOCK_BYTES as u32, 0, 0];
        let count = if chip.four_word_flash_begin { 4 } else { 5 };
        let begin = words(&params[..count]);
        self.command(Request {
            timeout: scaled_timeout(ERASE_SECONDS_PER_MB, image.len()),
            ..Request::new("FLASH_BEGIN", FLASH_BEGIN, &begin)
        })?;
        reporter.progress(Stage::Erase, "erasing flash", 1, 1);

        for (sequence, chunk) in image.chunks(BLOCK_BYTES).enumerate() {
            reporter.progress(Stage::Write, "writing flash", sequence, blocks);
            let mut data = words(&[BLOCK_BYTES as u32, sequence as u32, 0, 0]);
            data.extend(chunk);
            data.resize(16 + BLOCK_BYTES, ERASED);
            self.command(Request {
                checksum: checksum(&data[16..]),
                ..Request::new("FLASH_DATA", FLASH_DATA, &data)
            })?;
        }
        reporter.progress(Stage::Write, "writing flash", 1, 1);
        Ok(())
    }

    fn verify_image(&mut self, image: &[u8], reporter: &mut Reporter) -> Result<(), Error> {
        reporter.progress(Stage::Verify, "comparing MD5", 0, 1);
        let reply = self.command(Request {
            reply_bytes: 32,
            timeout: scaled_timeout(MD5_SECONDS_PER_MB, image.len()),
            ..Request::new("SPI_FLASH_MD5", SPI_FLASH_MD5, &words(&[0, image.len() as u32, 0, 0]))
        })?;
        if reply.data != format!("{:x}", md5::compute(image)).as_bytes() {
            return Err(Error::FlashFailed("flash MD5 does not match the image".to_owned()));
        }
        reporter.progress(Stage::Verify, "comparing MD5", 1, 1);
        Ok(())
    }

    fn read_register(&mut self, address: u32) -> Result<u32, Error> {
        Ok(self.command(Request::new("READ_REG", READ_REG, &words(&[address])))?.value)
    }

    fn write_register(&mut self, address: u32, value: u32) -> Result<(), Error> {
        let data = words(&[address, value, u32::MAX, 0]);
        self.command(Request::new("WRITE_REG", WRITE_REG, &data)).map(drop)
    }

    fn command(&mut self, request: Request<'_>) -> Result<Reply, Error> {
        let mut packet = vec![0x00, request.op];
        packet.extend((request.data.len() as u16).to_le_bytes());
        packet.extend(request.checksum.to_le_bytes());
        packet.extend(request.data);
        self.link.write_all(&slip_encode(&packet))?;
        self.link.flush()?;

        let deadline = Instant::now() + request.timeout;
        while let Some(frame) = self.next_frame(deadline)? {
            if frame.starts_with(&[0x01, request.op]) {
                return parse_reply(&request, &frame);
            }
        }
        Err(Error::FlashFailed(format!("no reply to {}", request.name)))
    }

    /// `None` once `deadline` has passed.
    fn next_frame(&mut self, deadline: Instant) -> io::Result<Option<Vec<u8>>> {
        let mut chunk = [0; 256];
        loop {
            if let Some(frame) = self.slip.frames.pop_front() {
                return Ok(Some(frame));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            match self.link.read(&mut chunk) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(count) => self.slip.push(&chunk[..count]),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
                    ) => {}
                Err(error) => return Err(error),
            }
        }
    }
}

/// The status byte pair follows the reply data; failures may omit that data.
fn parse_reply(request: &Request<'_>, frame: &[u8]) -> Result<Reply, Error> {
    let body = frame.get(8..).unwrap_or_default();
    if body.len() < 2 {
        return Err(Error::FlashFailed(format!("short ROM reply to {}", request.name)));
    }
    let status = body.get(request.reply_bytes..request.reply_bytes + 2).unwrap_or(&body[..2]);
    if status[0] != 0 || body.len() < request.reply_bytes + 2 {
        return Err(Error::FlashFailed(format!(
            "ROM rejected {} (error {:#04x})",
            request.name, status[1]
        )));
    }
    Ok(Reply { value: word(&frame[4..]), data: body[..request.reply_bytes].to_vec() })
}

const SLIP_END: u8 = 0xC0;
const SLIP_ESCAPE: u8 = 0xDB;
const SLIP_ESCAPED_END: u8 = 0xDC;
const SLIP_ESCAPED_ESCAPE: u8 = 0xDD;

fn slip_encode(packet: &[u8]) -> Vec<u8> {
    let mut encoded = vec![SLIP_END];
    for &byte in packet {
        match byte {
            SLIP_END => encoded.extend([SLIP_ESCAPE, SLIP_ESCAPED_END]),
            SLIP_ESCAPE => encoded.extend([SLIP_ESCAPE, SLIP_ESCAPED_ESCAPE]),
            _ => encoded.push(byte),
        }
    }
    encoded.push(SLIP_END);
    encoded
}

#[derive(Default)]
struct SlipDecoder {
    frames: VecDeque<Vec<u8>>,
    /// `None` until a delimiter is seen, which skips boot log text.
    partial: Option<Vec<u8>>,
    escaped: bool,
}

impl SlipDecoder {
    fn push(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if byte == SLIP_END {
                match self.partial.take() {
                    Some(frame) if !frame.is_empty() => self.frames.push_back(frame),
                    _ => self.partial = Some(Vec::new()),
                }
                self.escaped = false;
                continue;
            }
            let Some(frame) = &mut self.partial else { continue };
            match (self.escaped, byte) {
                (false, SLIP_ESCAPE) => {
                    self.escaped = true;
                    continue;
                }
                (true, SLIP_ESCAPED_END) => frame.push(SLIP_END),
                (true, SLIP_ESCAPED_ESCAPE) => frame.push(SLIP_ESCAPE),
                (true, _) => self.partial = None,
                (false, _) => frame.push(byte),
            }
            self.escaped = false;
        }
    }
}

fn words(values: &[u32]) -> Vec<u8> {
    values.iter().flat_map(|value| value.to_le_bytes()).collect()
}

fn word(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn checksum(data: &[u8]) -> u32 {
    u32::from(data.iter().fold(0xEF, |sum, byte| sum ^ byte))
}

fn scaled_timeout(seconds_per_mb: u64, bytes: usize) -> Duration {
    REPLY_TIMEOUT.max(Duration::from_millis(seconds_per_mb * bytes as u64 / 1000))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Emulates the ROM loader, including boot log noise and eight SYNC replies.
    struct FakeRom {
        slip: SlipDecoder,
        output: VecDeque<u8>,
        magic: Option<u32>,
        writes: Vec<(u32, u32)>,
        flash_begin: Vec<u8>,
        flash: Vec<u8>,
        flash_bytes: u32,
        attached: bool,
        corrupt: bool,
    }

    impl FakeRom {
        fn new() -> Self {
            Self {
                slip: SlipDecoder::default(),
                output: b"boot:0x7 (DOWNLOAD)\r\nwaiting for download\r\n".to_vec().into(),
                magic: None,
                writes: Vec::new(),
                flash_begin: Vec::new(),
                flash: vec![0; 0x4000],
                flash_bytes: 0,
                attached: false,
                corrupt: false,
            }
        }

        fn reply(&mut self, op: u8, value: u32, data: &[u8], error: u8) {
            let status = [u8::from(error != 0), error, 0, 0];
            let status = if self.magic.is_some() { &status[..2] } else { &status[..] };
            let mut packet = vec![0x01, op];
            packet.extend(((data.len() + status.len()) as u16).to_le_bytes());
            packet.extend(value.to_le_bytes());
            packet.extend(data);
            packet.extend(status);
            self.output.extend(slip_encode(&packet));
        }

        fn handle(&mut self, packet: &[u8]) {
            let (op, data) = (packet[1], &packet[8..]);
            assert_eq!(usize::from(u16::from_le_bytes([packet[2], packet[3]])), data.len());
            match op {
                SYNC => return (0..8).for_each(|_| self.reply(op, 0, &[], 0)),
                READ_REG => {
                    let value = match (self.magic, word(data)) {
                        (Some(magic), 0x4000_1000) => magic,
                        (None, 0x6000_80AC) => 0x1234,
                        _ => return self.reply(op, 0, &[], 0x05),
                    };
                    return self.reply(op, value, &[], 0);
                }
                WRITE_REG => {
                    assert_eq!(data[8..], words(&[u32::MAX, 0]));
                    self.writes.push((word(data), word(&data[4..])));
                }
                SPI_ATTACH => self.attached = true,
                SPI_SET_PARAMS => self.flash_bytes = word(&data[4..]),
                GET_SECURITY_INFO if self.magic.is_none() => {
                    return self.reply(op, 0, &words(&[0, 0, 0, 5, 0]), 0);
                }
                FLASH_BEGIN if self.attached => {
                    self.flash_begin = data.to_vec();
                    self.flash[..word(data) as usize].fill(ERASED);
                }
                FLASH_DATA if word(&packet[4..]) == checksum(&data[16..]) => {
                    let start = word(&data[4..]) as usize * BLOCK_BYTES;
                    self.flash[start..start + BLOCK_BYTES].copy_from_slice(&data[16..]);
                }
                SPI_FLASH_MD5 => {
                    self.flash[0] ^= u8::from(self.corrupt);
                    let digest = md5::compute(&self.flash[..word(&data[4..]) as usize]);
                    return self.reply(op, 0, format!("{digest:x}").as_bytes(), 0);
                }
                _ => return self.reply(op, 0, &[], 0x05),
            }
            self.reply(op, 0, &[], 0);
        }
    }

    impl Write for FakeRom {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.slip.push(bytes);
            while let Some(packet) = self.slip.frames.pop_front() {
                self.handle(&packet);
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Read for FakeRom {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.output.is_empty() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            self.output.read(buffer)
        }
    }

    /// Not a multiple of the block size, and full of bytes that SLIP has to escape.
    fn image() -> Vec<u8> {
        (0..BLOCK_BYTES * 3 + 100).map(|index| [0xC0, 0xDB, index as u8][index % 3]).collect()
    }

    fn flash_and_verify(link: FakeRom, chip: &EspChip) -> FakeRom {
        let mut rom = Rom::new(link);
        let reporter = &mut Reporter::new(|_| {});
        let image = image();
        rom.sync().unwrap();
        rom.expect_chip(chip).unwrap();
        rom.silence_watchdogs(&chip.watchdog).unwrap();
        rom.write_image(chip, &image, reporter).unwrap();
        rom.verify_image(&image, reporter).unwrap();
        assert_eq!(rom.link.flash[..image.len()], image);
        rom.link
    }

    #[test]
    fn c3_uses_the_super_watchdog_and_five_word_flash_begin() {
        let chip = ESP32_C3.with_flash_bytes(Some(32 << 20)).unwrap();
        let link = flash_and_verify(FakeRom::new(), &chip);
        assert_eq!(link.flash_bytes, 32 << 20);
        assert_eq!(link.flash_begin, words(&[image().len() as u32, 4, 0x400, 0, 0]));
        assert_eq!(
            link.writes,
            [
                (0x6000_80A8, 0x50D8_3AA1),
                (0x6000_8090, 0),
                (0x6000_80A8, 0),
                (0x6000_80B0, 0x8F1D_312A),
                (0x6000_80AC, 0x8000_1234),
                (0x6000_80B0, 0),
            ]
        );
    }

    #[test]
    fn classic_esp32_disables_rtc_and_timg0_and_uses_four_word_flash_begin() {
        let rom = FakeRom { magic: Some(0x00F0_1D83), ..FakeRom::new() };
        let link = flash_and_verify(rom, &ESP32_8M);
        assert_eq!(link.flash_bytes, 8 << 20);
        assert_eq!(link.flash_begin, words(&[image().len() as u32, 4, 0x400, 0]));
        assert_eq!(
            link.writes,
            [
                (0x3FF4_80A4, 0x50D8_3AA1),
                (0x3FF4_808C, 0),
                (0x3FF4_80A4, 0),
                (0x3FF5_F064, 0x50D8_3AA1),
                (0x3FF5_F048, 0),
                (0x3FF5_F064, 0),
            ]
        );
    }

    #[test]
    fn classic_esp32_rejects_mismatched_magic() {
        let mut rom = Rom::new(FakeRom { magic: Some(0xDEAD_BEEF), ..FakeRom::new() });
        let error = rom.expect_chip(&ESP32).unwrap_err();
        assert!(matches!(error, Error::FlashFailed(message)
            if message.contains("0xdeadbeef") && message.contains("0x00f01d83")));
    }

    #[test]
    fn classic_esp32_requires_a_chip_zero_bootloader_at_offset_0x1000() {
        let mut image = vec![0; 0x1000 + 14];
        image[0] = 0xE9;
        assert!(!ESP32.has_bootloader(&image));
        image[0x1000] = 0xE9;
        assert!(ESP32.has_bootloader(&image));
        image[0x1000 + 12] = 9;
        assert!(!ESP32.has_bootloader(&image));
    }

    #[test]
    fn rejects_the_wrong_chip_and_corrupted_flash() {
        let mut rom = Rom::new(FakeRom { corrupt: true, ..FakeRom::new() });
        assert!(matches!(rom.expect_chip(&ESP32_S3), Err(Error::FlashFailed(_))));
        let reporter = &mut Reporter::new(|_| {});
        rom.write_image(&ESP32_C3, &image(), reporter).unwrap();
        assert!(matches!(rom.verify_image(&image(), reporter), Err(Error::FlashFailed(_))));
    }

    #[test]
    fn accepts_two_status_bytes_and_rejects_truncated_replies() {
        let request = Request::new("READ_REG", READ_REG, &[]);
        let mut frame = [1, READ_REG, 2, 0, 0x83, 0x1D, 0xF0, 0, 0, 0];
        assert_eq!(parse_reply(&request, &frame).unwrap().value, 0x00F0_1D83);
        frame[8..].copy_from_slice(&[1, 0x05]);
        assert!(matches!(parse_reply(&request, &frame), Err(Error::FlashFailed(message))
            if message.contains("0x05")));
        for len in [8, 9] {
            assert!(matches!(parse_reply(&request, &frame[..len]), Err(Error::FlashFailed(_))));
        }
    }

    #[test]
    fn surfaces_the_rom_error_code() {
        let mut rom = Rom::new(FakeRom::new());
        let error = rom.read_register(0).unwrap_err();
        assert_eq!(error.to_string(), "ROM rejected READ_REG (error 0x05)");
    }
}
