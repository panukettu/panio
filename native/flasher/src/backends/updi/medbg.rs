//! JTAGICE3 protocol tunnelled through the CMSIS-DAP vendor commands of the on-board mEDBG.

use std::ffi::CString;
use std::thread;
use std::time::{Duration, Instant};

use hidapi::{HidApi, HidDevice};

use super::{UpdiTool, EEPROM_PAGE_BYTES, ERASE_APP_PAGE, FLASH_BASE, FLASH_BYTES};
use crate::backends::AVR_PAGE_BYTES;
use crate::detect::MEDBG;
use crate::error::Error;
use crate::hex::Page;

const PACKET_BYTES: usize = 64;
const FRAGMENT_BYTES: usize = PACKET_BYTES - 4;
const VENDOR_COMMAND: u8 = 0x80;
const VENDOR_RESPONSE: u8 = 0x81;
const TOKEN: u8 = 0x0E;

const SCOPE_GENERAL: u8 = 0x01;
const SCOPE_AVR: u8 = 0x12;

const SET_PARAMETER: u8 = 0x01;
const SIGN_ON: u8 = 0x10;
const SIGN_OFF: u8 = 0x11;
const ENTER_PROGMODE: u8 = 0x15;
const LEAVE_PROGMODE: u8 = 0x16;
const ERASE_MEMORY: u8 = 0x20;
const READ_MEMORY: u8 = 0x21;
const WRITE_MEMORY: u8 = 0x23;

const STATUS_MASK: u8 = 0xE0;
const STATUS_OK: u8 = 0x80;
const RESPONSE_DATA: u8 = 0x84;

const MEMORY_FLASH_PAGE: u8 = 0xB0;

/// `(context, parameter, value)` triples that select UPDI programming of an AVR.
const ARCHITECTURE_UPDI: (u8, u8, u8) = (0, 0, 5);
const SESSION_PROGRAMMING: (u8, u8, u8) = (0, 1, 1);
const CONNECTION_UPDI: (u8, u8, u8) = (1, 0, 8);
const CONTEXT_DEVICE: u8 = 2;

const HID_TIMEOUT_MS: i32 = 10_000;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(10);

/// Every EDBG transfer is one full-size request answered by one full-size response.
pub trait PacketLink {
    fn exchange(&mut self, request: &[u8; PACKET_BYTES]) -> Result<[u8; PACKET_BYTES], Error>;
}

impl PacketLink for HidDevice {
    fn exchange(&mut self, request: &[u8; PACKET_BYTES]) -> Result<[u8; PACKET_BYTES], Error> {
        // hidapi expects a leading report id; the mEDBG uses none.
        self.write(&[&[0], &request[..]].concat())?;
        let mut response = [0; PACKET_BYTES];
        match self.read_timeout(&mut response, HID_TIMEOUT_MS)? {
            0 => Err(Error::FlashFailed("mEDBG stopped responding".to_owned())),
            _ => Ok(response),
        }
    }
}

pub struct Medbg<H> {
    link: H,
    sequence: u16,
}

impl Medbg<HidDevice> {
    /// `serial` ties the HID interface to the virtual COM port of the same board.
    pub fn open(serial: Option<&str>) -> Result<Self, Error> {
        let api = HidApi::new()?;
        let path: CString = api
            .device_list()
            .filter(|device| (device.vendor_id(), device.product_id()) == MEDBG)
            .find(|device| serial.is_none() || device.serial_number() == serial)
            .map(|device| device.path().to_owned())
            .ok_or_else(|| Error::PortNotFound("no mEDBG HID interface found".to_owned()))?;
        let link = api
            .open_path(&path)
            .map_err(|error| Error::OpenFailed(format!("cannot open mEDBG: {error}")))?;
        Ok(Self::new(link))
    }
}

impl<H: PacketLink> Medbg<H> {
    fn new(link: H) -> Self {
        Self { link, sequence: 0 }
    }

    fn set_parameter(&mut self, context: u8, parameter: u8, value: &[u8]) -> Result<(), Error> {
        let mut command = vec![SCOPE_AVR, SET_PARAMETER, 0, context, parameter, value.len() as u8];
        command.extend(value);
        self.command(&command).map(drop)
    }

    /// Returns the response body, starting at its scope byte.
    fn command(&mut self, command: &[u8]) -> Result<Vec<u8>, Error> {
        let sequence = self.sequence;
        self.sequence = self.sequence.wrapping_add(1);
        let [low, high] = sequence.to_le_bytes();
        self.send(&[&[TOKEN, 0, low, high], command].concat())?;
        loop {
            let frame = self.receive()?;
            if frame.len() < 5 || frame[..3] != [TOKEN, low, high] {
                continue;
            }
            if frame[4] & STATUS_MASK != STATUS_OK {
                return Err(Error::FlashFailed(format!(
                    "mEDBG rejected command {:#04x}: {:02x?}",
                    command[1],
                    &frame[4..]
                )));
            }
            return Ok(frame[3..].to_vec());
        }
    }

    fn send(&mut self, frame: &[u8]) -> Result<(), Error> {
        let fragments = frame.chunks(FRAGMENT_BYTES);
        let count = fragments.len() as u8;
        for (index, fragment) in fragments.enumerate() {
            let mut packet = [0; PACKET_BYTES];
            packet[0] = VENDOR_COMMAND;
            packet[1] = (index as u8 + 1) << 4 | count;
            packet[2..4].copy_from_slice(&(fragment.len() as u16).to_be_bytes());
            packet[4..4 + fragment.len()].copy_from_slice(fragment);
            self.link.exchange(&packet)?;
        }
        Ok(())
    }

    fn receive(&mut self) -> Result<Vec<u8>, Error> {
        let mut request = [0; PACKET_BYTES];
        request[0] = VENDOR_RESPONSE;
        let deadline = Instant::now() + RESPONSE_TIMEOUT;
        let mut frame = Vec::new();
        while Instant::now() < deadline {
            let packet = self.link.exchange(&request)?;
            let (fragment, count) = (packet[1] >> 4, packet[1] & 0x0F);
            if packet[0] != VENDOR_RESPONSE || fragment == 0 {
                // The command is still executing.
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            let length = usize::from(u16::from_be_bytes([packet[2], packet[3]]));
            frame.extend(packet[4..].iter().take(length));
            if fragment == count {
                return Ok(frame);
            }
        }
        Err(Error::FlashFailed("no response from mEDBG".to_owned()))
    }
}

impl<H: PacketLink> UpdiTool for Medbg<H> {
    fn enter_programming(&mut self) -> Result<(), Error> {
        self.command(&[SCOPE_GENERAL, SIGN_ON, 0])?;
        for (context, parameter, value) in [ARCHITECTURE_UPDI, SESSION_PROGRAMMING, CONNECTION_UPDI]
        {
            self.set_parameter(context, parameter, &[value])?;
        }
        self.set_parameter(CONTEXT_DEVICE, 0, &device_descriptor())?;
        // The last byte asks for an external reset, needed when firmware has the target wedged.
        if self.command(&[SCOPE_AVR, SIGN_ON, 0, 0]).is_err() {
            self.command(&[SCOPE_AVR, SIGN_ON, 0, 1])?;
        }
        self.command(&[SCOPE_AVR, ENTER_PROGMODE, 0]).map(drop)
    }

    fn erase_page(&mut self, address: u32) -> Result<(), Error> {
        let mut command = vec![SCOPE_AVR, ERASE_MEMORY, 0, ERASE_APP_PAGE];
        command.extend(address.to_le_bytes());
        self.command(&command).map(drop)
    }

    fn write_page(&mut self, page: &Page) -> Result<(), Error> {
        let mut command = memory_command(WRITE_MEMORY, page.address, page.data.len());
        command.push(0);
        command.extend(&page.data);
        self.command(&command).map(drop)
    }

    fn read(&mut self, address: u32, length: usize) -> Result<Vec<u8>, Error> {
        let response = self.command(&memory_command(READ_MEMORY, address, length))?;
        match response.get(3..3 + length) {
            Some(data) if response[1] == RESPONSE_DATA => Ok(data.to_vec()),
            _ => Err(Error::FlashFailed(format!("mEDBG returned a short read at {address:#06x}"))),
        }
    }

    fn sign_off(&mut self) -> Result<(), Error> {
        self.command(&[SCOPE_AVR, LEAVE_PROGMODE, 0])?;
        self.command(&[SCOPE_AVR, SIGN_OFF, 0])?;
        self.command(&[SCOPE_GENERAL, SIGN_OFF, 0, 0]).map(drop)
    }
}

fn memory_command(command: u8, address: u32, length: usize) -> Vec<u8> {
    let mut bytes = vec![SCOPE_AVR, command, 0, MEMORY_FLASH_PAGE];
    bytes.extend(address.to_le_bytes());
    bytes.extend((length as u32).to_le_bytes());
    bytes
}

/// JTAGICE3 `updi_device_desc` for the ATmega4809; little-endian fields in wire order.
fn device_descriptor() -> Vec<u8> {
    let mut descriptor = Vec::with_capacity(48);
    descriptor.extend(FLASH_BASE.to_le_bytes());
    descriptor.extend([AVR_PAGE_BYTES as u8, EEPROM_PAGE_BYTES]);
    // NVMCTRL and OCD base addresses.
    descriptor.extend([0x1000u16, 0x0F80].map(u16::to_le_bytes).concat());
    // Minimum millivolts for UPDI clock dividers 1, 2, 4, 8, then the maximum pad kHz.
    descriptor.extend([4500u16, 2700, 2200, 1500, 750].map(u16::to_le_bytes).concat());
    descriptor.extend(FLASH_BYTES.to_le_bytes());
    // EEPROM and USERROW sizes.
    descriptor.extend([256u16, 64].map(u16::to_le_bytes).concat());
    // Fuse count, SYSCFG0 offset, then its AND/OR masks for writes and erases.
    descriptor.extend([10, 5, 0xFF, 0x00, 0xFF, 0x00]);
    // EEPROM, USERROW, signature, fuse and lock bit addresses.
    descriptor.extend([0x1400u16, 0x1300, 0x1100, 0x1280, 0x128A].map(u16::to_le_bytes).concat());
    // Device id, high bytes of flash base and page size, 16-bit addressing, dedicated UPDI pin.
    descriptor.extend([0x96, 0x51, 0, 0, 0, 1]);
    descriptor
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use super::*;
    use crate::backends::updi::program;
    use crate::reporter::Reporter;

    /// Emulates fragment reassembly, a busy response, and paged flash behind the mEDBG.
    struct FakeMedbg {
        incoming: Vec<u8>,
        responses: VecDeque<[u8; PACKET_BYTES]>,
        parameters: Vec<Vec<u8>>,
        flash: Vec<u8>,
        programming: bool,
    }

    impl FakeMedbg {
        fn handle(&mut self, frame: &[u8]) {
            assert_eq!(frame[..2], [TOKEN, 0]);
            let mut response = vec![TOKEN, frame[2], frame[3], frame[4]];
            response.extend(self.execute(&frame[4..]));
            response.push(0);
            let count = response.len().div_ceil(FRAGMENT_BYTES) as u8;
            let mut busy = [0; PACKET_BYTES];
            busy[0] = VENDOR_RESPONSE;
            self.responses.push_back(busy);
            for (index, fragment) in response.chunks(FRAGMENT_BYTES).enumerate() {
                let mut packet = [0; PACKET_BYTES];
                packet[..2].copy_from_slice(&[VENDOR_RESPONSE, (index as u8 + 1) << 4 | count]);
                packet[3] = fragment.len() as u8;
                packet[4..4 + fragment.len()].copy_from_slice(fragment);
                self.responses.push_back(packet);
            }
        }

        fn execute(&mut self, command: &[u8]) -> Vec<u8> {
            let field = |at: usize| {
                command
                    .get(at..at + 4)
                    .map_or(0, |bytes| u32::from_le_bytes(bytes.try_into().unwrap()) as usize)
            };
            match (command[0], command[1]) {
                (SCOPE_AVR, SET_PARAMETER) => self.parameters.push(command[3..].to_vec()),
                (SCOPE_AVR, ENTER_PROGMODE) => self.programming = true,
                (SCOPE_AVR, LEAVE_PROGMODE) => self.programming = false,
                (SCOPE_AVR, ERASE_MEMORY) if self.programming && command[3] == 0x04 => {
                    self.flash[field(4)..][..AVR_PAGE_BYTES].fill(0xFF);
                }
                (SCOPE_AVR, WRITE_MEMORY) if self.programming => {
                    let (address, length) = (field(4), field(8));
                    assert_eq!(command.len(), 13 + length);
                    assert!(self.flash[address..][..length].iter().all(|&b| b == 0xFF));
                    self.flash[address..address + length].copy_from_slice(&command[13..]);
                }
                (SCOPE_AVR, READ_MEMORY) if self.programming => {
                    let data = &self.flash[field(4)..][..field(8)];
                    return [&[RESPONSE_DATA, 0], data].concat();
                }
                (SCOPE_GENERAL | SCOPE_AVR, SIGN_ON | SIGN_OFF) => {}
                _ => return vec![0xA0, 0],
            }
            vec![STATUS_OK, 0]
        }
    }

    impl PacketLink for FakeMedbg {
        fn exchange(&mut self, request: &[u8; PACKET_BYTES]) -> Result<[u8; PACKET_BYTES], Error> {
            if request[0] == VENDOR_RESPONSE {
                return Ok(self.responses.pop_front().expect("response requested without command"));
            }
            assert_eq!(request[0], VENDOR_COMMAND);
            self.incoming.extend(&request[4..4 + usize::from(request[3])]);
            if request[1] >> 4 == request[1] & 0x0F {
                let frame = std::mem::take(&mut self.incoming);
                self.handle(&frame);
            }
            let mut acknowledgement = [0; PACKET_BYTES];
            acknowledgement[..2].copy_from_slice(&[VENDOR_COMMAND, 1]);
            Ok(acknowledgement)
        }
    }

    #[test]
    fn programs_and_verifies_across_fragmented_packets() {
        let mut tool = Medbg::new(FakeMedbg {
            incoming: Vec::new(),
            responses: VecDeque::new(),
            parameters: Vec::new(),
            flash: vec![0; FLASH_BYTES as usize],
            programming: false,
        });
        let pages = [0, 0x0200, 0xBF80].map(|address| Page { address, data: (0..128).collect() });
        tool.enter_programming().unwrap();
        program(&mut tool, &pages, true, &mut Reporter::new(|_| {})).unwrap();
        tool.sign_off().unwrap();

        for page in pages {
            let at = page.address as usize;
            assert_eq!(tool.link.flash[at..at + 128], page.data);
        }
        assert_eq!(tool.link.flash[0x0280], 0);
        assert!(!tool.link.programming);
        assert_eq!(tool.link.parameters[..3], [[0, 0, 1, 5], [0, 1, 1, 1], [1, 0, 1, 8]]);
        assert_eq!(tool.link.parameters[3][..3], [CONTEXT_DEVICE, 0, 48]);
        assert_eq!(tool.link.parameters[3].len(), 3 + 48);
    }
}
