mod avr109;
mod espflash_backend;
mod stk500v1;
mod uf2_picoboot;
mod updi;

use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::time::Instant;

use crate::detect::{self, Rp2Chip};
use crate::error::Error;
use crate::hex::{HexImage, Page};
use crate::protocol::{Board, Event, FlashProtocol, FlashRequest, ResetRequest, Stage};
use crate::reporter::Reporter;
use crate::serial;

const AVR_PAGE_BYTES: usize = 128;

pub struct Flashed {
    pub bytes: usize,
    pub port: String,
}

pub fn flash(request: &FlashRequest, reporter: &mut Reporter) -> Result<(), Error> {
    let started = Instant::now();
    let flashed = dispatch(request, reporter)?;
    reporter.emit(Event::FlashComplete {
        bytes: flashed.bytes,
        duration_ms: started.elapsed().as_millis() as u64,
        port: flashed.port,
    });
    Ok(())
}

pub fn reset(request: &ResetRequest, reporter: &mut Reporter) -> Result<(), Error> {
    match request.protocol {
        FlashProtocol::Uf2Picoboot | FlashProtocol::Avr109 => serial::touch_1200(&request.port)?,
        FlashProtocol::Espflash => espflash_backend::reset(&request.port)?,
        FlashProtocol::Stk500v1 => stk500v1::reset(&request.port)?,
        FlashProtocol::Updi => updi::reset(&request.port)?,
    }
    reporter.emit(Event::ResetComplete { port: request.port.clone() });
    Ok(())
}

fn dispatch(request: &FlashRequest, reporter: &mut Reporter) -> Result<Flashed, Error> {
    use espflash_backend::{
        ESP32, ESP32_8M, ESP32_C3, ESP32_C5, ESP32_C6, ESP32_S3, ESP32_S3_4M, ESP32_S3_N16R8,
    };
    use Board::*;
    use FlashProtocol::*;

    match (request.protocol, request.board) {
        (
            Uf2Picoboot,
            Pico | Picow | PicoLipo | MakerPiPicoMiniW | FeatherRp2040 | WsRp2040Round,
        ) => uf2_picoboot::flash(Rp2Chip::Rp2040, request, reporter),
        (Uf2Picoboot, Pico2 | Pico2w | BeetleRp2350) => {
            uf2_picoboot::flash(Rp2Chip::Rp2350, request, reporter)
        }
        (Espflash, Esp32) => espflash_backend::flash(ESP32, request, reporter),
        (Espflash, M5stickcPlus2) => espflash_backend::flash(ESP32_8M, request, reporter),
        (Espflash, Esp32S3 | XiaoEsp32S3) => espflash_backend::flash(ESP32_S3, request, reporter),
        (Espflash, Esp32S3N16R8) => espflash_backend::flash(ESP32_S3_N16R8, request, reporter),
        (Espflash, Esp32S3Supermini) => espflash_backend::flash(ESP32_S3_4M, request, reporter),
        (Espflash, Esp32C3 | Esp32C3Supermini | Esp32C3Oled) => {
            espflash_backend::flash(ESP32_C3, request, reporter)
        }
        (Espflash, Esp32C6 | Esp32C6Supermini) => {
            espflash_backend::flash(ESP32_C6, request, reporter)
        }
        (Espflash, Esp32C5) => espflash_backend::flash(ESP32_C5, request, reporter),
        (Stk500v1, ArduinoNano) => stk500v1::flash(request, reporter),
        (Avr109, ArduinoMicro) => avr109::flash(request, reporter),
        (Updi, ArduinoUnoV2) => updi::flash(request, reporter),
        (protocol, board) => {
            Err(Error::Protocol(format!("{board} cannot be flashed with {protocol}")))
        }
    }
}

fn serial_port_of(request: &FlashRequest) -> Result<String, Error> {
    match &request.port {
        Some(port) => Ok(port.clone()),
        None => detect::resolve_serial(request.board),
    }
}

fn read_artifact(path: &Path) -> Result<Vec<u8>, Error> {
    let bytes = fs::read(path).map_err(|error| {
        Error::InvalidArtifact(format!("cannot read {}: {error}", path.display()))
    })?;
    if bytes.is_empty() {
        return Err(Error::InvalidArtifact(format!("{} is empty", path.display())));
    }
    Ok(bytes)
}

fn load_hex(path: &Path, capacity: u32) -> Result<HexImage, Error> {
    let text = String::from_utf8(read_artifact(path)?)
        .map_err(|_| Error::InvalidArtifact(format!("{} is not Intel HEX", path.display())))?;
    let image = HexImage::parse(&text)
        .map_err(|error| Error::InvalidArtifact(format!("{}: {error}", path.display())))?;
    if image.len() == 0 {
        return Err(Error::InvalidArtifact(format!("{} contains no data", path.display())));
    }
    if image.end() > capacity {
        return Err(Error::InvalidArtifact(format!(
            "image ends at {:#x}, past the {capacity} bytes available to applications",
            image.end()
        )));
    }
    Ok(image)
}

fn read_reply(link: &mut impl Read, reply: &mut [u8], command: &str) -> Result<(), Error> {
    link.read_exact(reply).map_err(|error| match error.kind() {
        io::ErrorKind::TimedOut => Error::FlashFailed(format!("no reply to {command}")),
        _ => error.into(),
    })
}

/// Reads every page back through `read` and compares it with the image.
fn verify_pages(
    pages: &[Page],
    reporter: &mut Reporter,
    mut read: impl FnMut(&Page) -> Result<Vec<u8>, Error>,
) -> Result<(), Error> {
    for (index, page) in pages.iter().enumerate() {
        reporter.progress(Stage::Verify, "verifying flash", index, pages.len());
        if read(page)? != page.data {
            return Err(Error::FlashFailed(format!(
                "verify mismatch in page {:#06x}",
                page.address
            )));
        }
    }
    reporter.progress(Stage::Verify, "verifying flash", 1, 1);
    Ok(())
}
