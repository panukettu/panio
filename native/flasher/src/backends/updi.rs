//! Arduino Uno WiFi Rev2 (ATmega4809): on-board mEDBG over USB HID, or a jtag2updi serial adapter.

mod jtag2updi;
mod medbg;

use self::jtag2updi::Jtag2Updi;
use self::medbg::Medbg;
use super::{load_hex, serial_port_of, verify_pages, Flashed, AVR_PAGE_BYTES};
use crate::detect;
use crate::error::Error;
use crate::hex::Page;
use crate::protocol::{FlashRequest, Stage};
use crate::reporter::Reporter;

const FLASH_BYTES: u32 = 0xC000;
/// Flash position in the UPDI data space.
const FLASH_BASE: u16 = 0x4000;
const EEPROM_PAGE_BYTES: u8 = 64;
const ERASE_APP_PAGE: u8 = 0x04;

/// Target access through a programmer; addresses are relative to the start of flash.
trait UpdiTool {
    fn enter_programming(&mut self) -> Result<(), Error>;
    fn erase_page(&mut self, address: u32) -> Result<(), Error>;
    fn write_page(&mut self, page: &Page) -> Result<(), Error>;
    fn read(&mut self, address: u32, length: usize) -> Result<Vec<u8>, Error>;
    /// Leaves programming mode, which restarts the target.
    fn sign_off(&mut self) -> Result<(), Error>;
}

pub fn flash(request: &FlashRequest, reporter: &mut Reporter) -> Result<Flashed, Error> {
    let image = load_hex(&request.artifact, FLASH_BYTES)?;
    let port = serial_port_of(request)?;
    let pages = image.pages(AVR_PAGE_BYTES);
    reporter.progress(Stage::Connect, "signing on to UPDI programmer", 0, 1);
    let mut tool = connect(&port, request.baud)?;
    reporter.progress(Stage::Connect, "signing on to UPDI programmer", 1, 1);
    let programmed = program(tool.as_mut(), &pages, request.verify, reporter);
    // Always sign off: an abandoned session keeps the target held in programming mode.
    let released = tool.sign_off();
    programmed.and(released)?;
    Ok(Flashed { bytes: image.len(), port })
}

pub fn reset(port: &str) -> Result<(), Error> {
    connect(port, None)?.sign_off()
}

fn connect(port: &str, baud: Option<u32>) -> Result<Box<dyn UpdiTool>, Error> {
    let usb = detect::usb_info(port);
    let mut tool: Box<dyn UpdiTool> = match usb {
        Some(usb) if (usb.vid, usb.pid) == detect::MEDBG => {
            Box::new(Medbg::open(usb.serial_number.as_deref())?)
        }
        _ => Box::new(Jtag2Updi::open(port, baud)?),
    };
    tool.enter_programming().map_err(|error| {
        Error::SyncFailed(format!("ATmega4809 did not enter programming mode: {error}"))
    })?;
    Ok(tool)
}

fn program(
    tool: &mut dyn UpdiTool,
    pages: &[Page],
    verify: bool,
    reporter: &mut Reporter,
) -> Result<(), Error> {
    // Chip erase also clears EEPROM unless the board has the EESAVE fuse set.
    for (index, page) in pages.iter().enumerate() {
        reporter.progress(Stage::Erase, "erasing flash", index, pages.len());
        tool.erase_page(page.address)?;
    }
    reporter.progress(Stage::Erase, "erasing flash", 1, 1);
    for (index, page) in pages.iter().enumerate() {
        reporter.progress(Stage::Write, "writing flash", index, pages.len());
        tool.write_page(page)?;
    }
    reporter.progress(Stage::Write, "writing flash", 1, 1);
    if verify {
        verify_pages(pages, reporter, |page| tool.read(page.address, page.data.len()))?;
    }
    Ok(())
}
