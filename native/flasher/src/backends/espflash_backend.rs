//! ESP32-S3/C3/C6/C5: the serial protocol of the ROM bootloader, without a RAM stub.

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
const UART_CLKDIV: u32 = 0x6000_0014;
const RTC_WDT_KEY: u32 = 0x50D8_3AA1;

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
    id: u16,
    flash_bytes: u32,
    bootloader_offset: usize,
    watchdog: Watchdog,
    /// Register whose bit 0 keeps the chip in download mode across resets.
    force_download: Option<u32>,
    /// Register holding the crystal frequency (MHz, bits 24..31) the ROM assumes.
    assumed_crystal: Option<u32>,
}

impl EspChip {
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
    rtc_config: u32,
    rtc_protect: u32,
    super_config: u32,
    super_protect: u32,
    super_key: u32,
    super_auto_feed: u32,
}

const LP_WATCHDOG: Watchdog = Watchdog {
    rtc_config: 0x600B_1C00,
    rtc_protect: 0x600B_1C18,
    super_config: 0x600B_1C1C,
    super_protect: 0x600B_1C20,
    super_key: 0x50D8_3AA1,
    super_auto_feed: 1 << 18,
};

pub const ESP32_S3: EspChip = EspChip {
    name: "ESP32-S3",
    id: 9,
    flash_bytes: 8 << 20,
    bootloader_offset: 0,
    watchdog: Watchdog {
        rtc_config: 0x6000_8098,
        rtc_protect: 0x6000_80B0,
        super_config: 0x6000_80B4,
        super_protect: 0x6000_80B8,
        super_key: 0x8F1D_312A,
        super_auto_feed: 1 << 31,
    },
    force_download: Some(0x6000_812C),
    assumed_crystal: None,
};

pub const ESP32_S3_4M: EspChip = EspChip { flash_bytes: 4 << 20, ..ESP32_S3 };
pub const ESP32_S3_N16R8: EspChip = EspChip { flash_bytes: 16 << 20, ..ESP32_S3 };

pub const ESP32_C3: EspChip = EspChip {
    name: "ESP32-C3",
    id: 5,
    flash_bytes: 4 << 20,
    bootloader_offset: 0,
    watchdog: Watchdog {
        rtc_config: 0x6000_8090,
        rtc_protect: 0x6000_80A8,
        super_config: 0x6000_80AC,
        super_protect: 0x6000_80B0,
        super_key: 0x8F1D_312A,
        super_auto_feed: 1 << 31,
    },
    force_download: None,
    assumed_crystal: None,
};

pub const ESP32_C6: EspChip = EspChip {
    name: "ESP32-C6",
    id: 13,
    flash_bytes: 4 << 20,
    bootloader_offset: 0,
    watchdog: LP_WATCHDOG,
    force_download: None,
    assumed_crystal: None,
};

pub const ESP32_C5: EspChip = EspChip {
    name: "ESP32-C5",
    id: 23,
    flash_bytes: 4 << 20,
    bootloader_offset: 0x2000,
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
    if usb_jtag {
        rom.silence_watchdogs(&chip.watchdog)?;
    } else {
        rom.raise_baud(chip, request.baud.unwrap_or(DEFAULT_BAUD))?;
    }
    rom.write_image(chip.flash_bytes, &image, reporter)?;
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
    let header = image.get(chip.bootloader_offset..).unwrap_or_default();
    let id = header.get(IMAGE_CHIP_ID_OFFSET..IMAGE_CHIP_ID_OFFSET + 2);
    if header.first() != Some(&IMAGE_MAGIC) || id != Some(&chip.id.to_le_bytes()[..]) {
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
        let info = self.command(Request {
            reply_bytes: 20,
            ..Request::new("GET_SECURITY_INFO", GET_SECURITY_INFO, &[])
        })?;
        let id = word(&info.data[12..]);
        if id != u32::from(chip.id) {
            return Err(Error::FlashFailed(format!(
                "connected chip has id {id}, expected {} ({})",
                chip.id, chip.name
            )));
        }
        Ok(())
    }

    /// Over USB-JTAG a reset leaves the watchdogs running, and they would interrupt the flash.
    fn silence_watchdogs(&mut self, watchdog: &Watchdog) -> Result<(), Error> {
        self.write_register(watchdog.rtc_protect, RTC_WDT_KEY)?;
        self.write_register(watchdog.rtc_config, 0)?;
        self.write_register(watchdog.rtc_protect, 0)?;
        self.write_register(watchdog.super_protect, watchdog.super_key)?;
        let config = self.read_register(watchdog.super_config)?;
        self.write_register(watchdog.super_config, config | watchdog.super_auto_feed)?;
        self.write_register(watchdog.super_protect, 0)
    }

    fn write_image(
        &mut self,
        flash_bytes: u32,
        image: &[u8],
        reporter: &mut Reporter,
    ) -> Result<(), Error> {
        let blocks = image.len().div_ceil(BLOCK_BYTES);
        self.command(Request::new("SPI_ATTACH", SPI_ATTACH, &[0; 8]))?;
        let geometry = words(&[0, flash_bytes, 0x1_0000, 0x1000, 0x100, 0xFFFF]);
        self.command(Request::new("SPI_SET_PARAMS", SPI_SET_PARAMS, &geometry))?;

        reporter.progress(Stage::Erase, "erasing flash", 0, 1);
        let begin = words(&[image.len() as u32, blocks as u32, BLOCK_BYTES as u32, 0, 0]);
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
            if frame.len() < 10 || frame[0] != 0x01 || frame[1] != request.op {
                continue;
            }
            return parse_reply(&request, &frame);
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
    let body = &frame[8..];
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

    /// Emulates the ROM loader: boot log noise, eight SYNC replies, four status bytes per reply.
    struct FakeRom {
        slip: SlipDecoder,
        output: VecDeque<u8>,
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
                flash: vec![0; 0x4000],
                flash_bytes: 0,
                attached: false,
                corrupt: false,
            }
        }

        fn reply(&mut self, op: u8, data: &[u8], error: u8) {
            let status = [u8::from(error != 0), error, 0, 0];
            let mut packet = vec![0x01, op];
            packet.extend(((data.len() + 4) as u16).to_le_bytes());
            packet.extend([0; 4]);
            packet.extend(data);
            packet.extend(status);
            self.output.extend(slip_encode(&packet));
        }

        fn handle(&mut self, packet: &[u8]) {
            let (op, data) = (packet[1], &packet[8..]);
            assert_eq!(usize::from(u16::from_le_bytes([packet[2], packet[3]])), data.len());
            match op {
                SYNC => (0..8).for_each(|_| self.reply(op, &[], 0)),
                SPI_ATTACH => {
                    self.attached = true;
                    self.reply(op, &[], 0);
                }
                SPI_SET_PARAMS => {
                    self.flash_bytes = word(&data[4..]);
                    self.reply(op, &[], 0);
                }
                GET_SECURITY_INFO => self.reply(op, &words(&[0, 0, 0, 5, 0]), 0),
                FLASH_BEGIN if self.attached => {
                    self.flash[..word(data) as usize].fill(ERASED);
                    self.reply(op, &[], 0);
                }
                FLASH_DATA if word(&packet[4..]) == checksum(&data[16..]) => {
                    let start = word(&data[4..]) as usize * BLOCK_BYTES;
                    self.flash[start..start + BLOCK_BYTES].copy_from_slice(&data[16..]);
                    self.reply(op, &[], 0);
                }
                SPI_FLASH_MD5 => {
                    self.flash[0] ^= u8::from(self.corrupt);
                    let digest = md5::compute(&self.flash[..word(&data[4..]) as usize]);
                    self.reply(op, format!("{digest:x}").as_bytes(), 0);
                }
                _ => self.reply(op, &[], 0x05),
            }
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

    #[test]
    fn syncs_through_boot_noise_and_writes_a_verified_image() {
        let mut rom = Rom::new(FakeRom::new());
        let chip = ESP32_C3.with_flash_bytes(Some(32 << 20)).unwrap();
        rom.sync().unwrap();
        rom.expect_chip(&chip).unwrap();
        let reporter = &mut Reporter::new(|_| {});
        rom.write_image(chip.flash_bytes, &image(), reporter).unwrap();
        rom.verify_image(&image(), reporter).unwrap();
        assert_eq!(rom.link.flash_bytes, 32 << 20);
        assert_eq!(rom.link.flash[..image().len()], image());
    }

    #[test]
    fn rejects_the_wrong_chip_and_corrupted_flash() {
        let mut rom = Rom::new(FakeRom { corrupt: true, ..FakeRom::new() });
        assert!(matches!(rom.expect_chip(&ESP32_S3), Err(Error::FlashFailed(_))));
        let reporter = &mut Reporter::new(|_| {});
        rom.write_image(ESP32_C3.flash_bytes, &image(), reporter).unwrap();
        assert!(matches!(rom.verify_image(&image(), reporter), Err(Error::FlashFailed(_))));
    }

    #[test]
    fn surfaces_the_rom_error_code() {
        let mut rom = Rom::new(FakeRom::new());
        let error = rom.read_register(0).unwrap_err();
        assert_eq!(error.to_string(), "ROM rejected READ_REG (error 0x05)");
    }
}
