//! RP2040 / RP2350: UF2 copy to the BOOTSEL volume, with PICOBOOT USB presence as cross-check.

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use nusb::MaybeFuture;

use super::{read_artifact, Flashed};
use crate::detect::{self, Rp2Chip, Uf2Volume};
use crate::error::Error;
use crate::protocol::{FlashRequest, Stage};
use crate::reporter::Reporter;
use crate::serial;

const BLOCK_BYTES: usize = 512;
const MAGIC_START: [u32; 2] = [0x0A32_4655, 0x9E5D_5157];
const MAGIC_END: u32 = 0x0AB1_6F30;
const FLAG_FAMILY_ID: u32 = 0x2000;

const RP2040: u32 = 0xE48B_FF56;
const RP2350_ARM_S: u32 = 0xE48B_FF59;
const RP2350_RISCV: u32 = 0xE48B_FF5A;

const COPY_CHUNK_BYTES: usize = 64 * BLOCK_BYTES;
const MOUNT_TIMEOUT: Duration = Duration::from_secs(15);
const REBOOT_TIMEOUT: Duration = Duration::from_secs(15);
const POLL_INTERVAL: Duration = Duration::from_millis(100);

pub fn flash(
    chip: Rp2Chip,
    request: &FlashRequest,
    reporter: &mut Reporter,
) -> Result<Flashed, Error> {
    let image = read_artifact(&request.artifact)?;
    check_uf2(&image, chip)?;
    let (volume, serial) = enter_bootsel(chip, request, reporter)?;
    copy_image(&volume, &image, reporter)?;
    await_reboot(&volume, chip, reporter)?;
    let port = serial.unwrap_or_else(|| volume.display().to_string());
    Ok(Flashed { bytes: image.len(), port })
}

fn check_uf2(image: &[u8], chip: Rp2Chip) -> Result<(), Error> {
    let families: &[u32] = match chip {
        Rp2Chip::Rp2040 => &[RP2040],
        Rp2Chip::Rp2350 => &[RP2350_ARM_S, RP2350_RISCV],
    };
    let blocks = image.chunks_exact(BLOCK_BYTES);
    let well_formed = blocks.remainder().is_empty()
        && blocks.clone().all(|block| {
            [word(block, 0), word(block, 4)] == MAGIC_START && word(block, 508) == MAGIC_END
        });
    if !well_formed {
        return Err(Error::InvalidArtifact("artifact is not a UF2 image".to_owned()));
    }
    // RP2350 images may open with an errata block of another family, so one match is enough.
    let mut blocks = blocks;
    if !blocks
        .any(|block| word(block, 8) & FLAG_FAMILY_ID != 0 && families.contains(&word(block, 28)))
    {
        return Err(Error::InvalidArtifact(format!("UF2 image is not built for {chip:?}")));
    }
    Ok(())
}

fn word(block: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([block[offset], block[offset + 1], block[offset + 2], block[offset + 3]])
}

/// Returns the mounted volume and, when the board was running firmware, its serial port.
fn enter_bootsel(
    chip: Rp2Chip,
    request: &FlashRequest,
    reporter: &mut Reporter,
) -> Result<(PathBuf, Option<String>), Error> {
    let mounted = volumes(chip);
    let requested = request.port.as_deref().map(Path::new);
    if let Some(volume) = mounted.iter().find(|volume| Some(volume.as_path()) == requested) {
        return Ok((volume.clone(), None));
    }
    if requested.is_none() {
        match mounted.as_slice() {
            [volume] => return Ok((volume.clone(), None)),
            [] if bootsel_visible(chip) == Some(true) => {
                return Ok((await_mount(chip, &mounted, reporter)?, None));
            }
            [] => {}
            _ => {
                return Err(Error::PortNotFound(format!(
                    "several {chip:?} boards are in BOOTSEL, pass one explicitly: {mounted:?}"
                )))
            }
        }
    }
    let serial = super::serial_port_of(request)?;
    reporter.progress(Stage::Reset, "rebooting into BOOTSEL", 0, 1);
    serial::touch_1200(&serial)?;
    reporter.progress(Stage::Reset, "rebooting into BOOTSEL", 1, 1);
    Ok((await_mount(chip, &mounted, reporter)?, Some(serial)))
}

fn volumes(chip: Rp2Chip) -> Vec<PathBuf> {
    let matches_chip = |volume: &Uf2Volume| volume.chip == chip;
    detect::uf2_volumes().into_iter().filter(matches_chip).map(|volume| volume.path).collect()
}

/// Whether the bootrom's PICOBOOT device is on the bus; `None` when USB cannot be listed.
fn bootsel_visible(chip: Rp2Chip) -> Option<bool> {
    let mut devices = nusb::list_devices().wait().ok()?;
    Some(devices.any(|device| (device.vendor_id(), device.product_id()) == chip.bootsel_id()))
}

fn await_mount(
    chip: Rp2Chip,
    already_mounted: &[PathBuf],
    reporter: &mut Reporter,
) -> Result<PathBuf, Error> {
    let message = "waiting for the UF2 volume";
    reporter.progress(Stage::Connect, message, 0, 1);
    let deadline = Instant::now() + MOUNT_TIMEOUT;
    while Instant::now() < deadline {
        if let Some(volume) = volumes(chip).into_iter().find(|path| !already_mounted.contains(path))
        {
            reporter.progress(Stage::Connect, message, 1, 1);
            return Ok(volume);
        }
        thread::sleep(POLL_INTERVAL);
    }
    Err(Error::SyncFailed(match bootsel_visible(chip) {
        Some(true) => format!("{chip:?} is in BOOTSEL but its UF2 volume was never mounted"),
        _ => format!("{chip:?} did not enter BOOTSEL; hold BOOTSEL while plugging it in"),
    }))
}

fn copy_image(volume: &Path, image: &[u8], reporter: &mut Reporter) -> Result<(), Error> {
    let target = volume.join("PANIO.UF2");
    let mut file = File::create(&target).map_err(|error| {
        Error::OpenFailed(format!("cannot create {}: {error}", target.display()))
    })?;
    let mut written = 0;
    for chunk in image.chunks(COPY_CHUNK_BYTES) {
        reporter.progress(Stage::Write, "copying UF2 image", written, image.len());
        written += chunk.len();
        match file.write_all(chunk) {
            // The bootrom reboots on the last block, which can fail that write after the fact.
            Err(error) if written < image.len() => return Err(error.into()),
            _ => {}
        }
        // Only paces progress to the device; `await_reboot` decides whether the flash succeeded.
        let _ = file.sync_data();
    }
    reporter.progress(Stage::Write, "copying UF2 image", 1, 1);
    Ok(())
}

/// The bootrom reboots only after receiving every block of an image it accepts.
fn await_reboot(volume: &Path, chip: Rp2Chip, reporter: &mut Reporter) -> Result<(), Error> {
    let message = "waiting for the board to reboot";
    reporter.progress(Stage::Verify, message, 0, 1);
    let deadline = Instant::now() + REBOOT_TIMEOUT;
    while Instant::now() < deadline {
        if detect::volume_chip(volume).is_none() || bootsel_visible(chip) == Some(false) {
            reporter.progress(Stage::Verify, message, 1, 1);
            return Ok(());
        }
        thread::sleep(POLL_INTERVAL);
    }
    Err(Error::FlashFailed("board stayed in BOOTSEL; the bootrom rejected the image".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(flags: u32, family: u32) -> Vec<u8> {
        let mut block = vec![0; BLOCK_BYTES];
        for (offset, value) in
            [(0, MAGIC_START[0]), (4, MAGIC_START[1]), (8, flags), (28, family), (508, MAGIC_END)]
        {
            block[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        }
        block
    }

    #[test]
    fn accepts_only_uf2_images_for_the_connected_chip() {
        let rp2040 = block(FLAG_FAMILY_ID, RP2040);
        let errata = block(FLAG_FAMILY_ID, 0xE48B_FF57);
        let rp2350 = [errata, block(FLAG_FAMILY_ID, RP2350_ARM_S)].concat();
        assert!(check_uf2(&rp2040, Rp2Chip::Rp2040).is_ok());
        assert!(check_uf2(&rp2350, Rp2Chip::Rp2350).is_ok());
        for (image, chip) in [
            (rp2040.clone(), Rp2Chip::Rp2350),
            (rp2350, Rp2Chip::Rp2040),
            (block(0, RP2040), Rp2Chip::Rp2040),
            (rp2040[..500].to_vec(), Rp2Chip::Rp2040),
            (vec![0; BLOCK_BYTES], Rp2Chip::Rp2040),
        ] {
            assert!(matches!(check_uf2(&image, chip), Err(Error::InvalidArtifact(_))));
        }
    }
}
