//! JTAGICE mkII framing as implemented by the jtag2updi serial adapter firmware.

use std::io::{Read, Write};
use std::thread;
use std::time::Duration;

use serialport::{ClearBuffer, SerialPort};

use super::{UpdiTool, EEPROM_PAGE_BYTES, ERASE_APP_PAGE, FLASH_BASE};
use crate::backends::{read_reply, AVR_PAGE_BYTES};
use crate::error::Error;
use crate::hex::Page;
use crate::serial::{self, Port};

const MESSAGE_START: u8 = 0x1B;
const TOKEN: u8 = 0x0E;
/// The adapter's own message buffer size.
const MAX_BODY_BYTES: usize = 700;

const SIGN_OFF: u8 = 0x00;
const SIGN_ON: u8 = 0x01;
const SET_PARAMETER: u8 = 0x02;
const WRITE_MEMORY: u8 = 0x04;
const READ_MEMORY: u8 = 0x05;
const SET_DEVICE_DESCRIPTOR: u8 = 0x0C;
const ENTER_PROGMODE: u8 = 0x14;
const ERASE: u8 = 0x34;

const RESPONSE_OK: u8 = 0x80;
const RESPONSE_MEMORY: u8 = 0x82;
const RESPONSE_SIGN_ON: u8 = 0x86;

const PARAMETER_BAUD: u8 = 0x05;
const MEMORY_FLASH: u8 = 0xC0;

const DESCRIPTOR_BYTES: usize = 298;
const DESCRIPTOR_FLASH_PAGE: usize = 243;
const DESCRIPTOR_EEPROM_PAGE: usize = 245;

const SIGN_ON_BAUD: u32 = 19_200;
const DEFAULT_BAUD: u32 = 115_200;
/// Outlasts the bootloader of an Arduino-based adapter that resets when its port opens.
const SIGN_ON_ATTEMPTS: usize = 10;
const SIGN_ON_TIMEOUT: Duration = Duration::from_millis(500);
const REPLY_TIMEOUT: Duration = Duration::from_secs(3);

pub struct Jtag2Updi<L> {
    link: L,
    sequence: u16,
}

impl Jtag2Updi<Port> {
    pub fn open(name: &str, baud: Option<u32>) -> Result<Self, Error> {
        let baud = baud.unwrap_or(DEFAULT_BAUD);
        let baud_code = baud_code(baud)?;
        let mut tool =
            Self { link: serial::open(name, SIGN_ON_BAUD, SIGN_ON_TIMEOUT)?, sequence: 0 };
        let signed_on = (0..SIGN_ON_ATTEMPTS).any(|_| {
            let _ = tool.link.clear(ClearBuffer::Input);
            tool.command(&[SIGN_ON], RESPONSE_SIGN_ON).is_ok()
        });
        if !signed_on {
            return Err(Error::SyncFailed(format!("no jtag2updi adapter answered on {name}")));
        }
        tool.link.set_timeout(REPLY_TIMEOUT)?;
        // The adapter acknowledges at the old rate, then switches.
        tool.command(&[SET_PARAMETER, PARAMETER_BAUD, baud_code], RESPONSE_OK)?;
        tool.link.set_baud_rate(baud)?;
        thread::sleep(Duration::from_millis(50));
        Ok(tool)
    }
}

fn baud_code(baud: u32) -> Result<u8, Error> {
    match baud {
        19_200 => Ok(0x04),
        38_400 => Ok(0x05),
        57_600 => Ok(0x06),
        115_200 => Ok(0x07),
        _ => Err(Error::Protocol(format!("jtag2updi does not support {baud} baud"))),
    }
}

impl<L: Read + Write> Jtag2Updi<L> {
    /// Returns the reply without its status byte.
    fn command(&mut self, body: &[u8], expected: u8) -> Result<Vec<u8>, Error> {
        let sequence = self.sequence;
        self.sequence = self.sequence.wrapping_add(1);
        self.link.write_all(&encode(sequence, body))?;
        self.link.flush()?;
        loop {
            let (answered, reply) = self.receive()?;
            if answered != sequence {
                continue;
            }
            return match reply.split_first() {
                Some((&status, data)) if status == expected => Ok(data.to_vec()),
                _ => Err(Error::FlashFailed(format!(
                    "jtag2updi rejected command {:#04x}: {reply:02x?}",
                    body[0]
                ))),
            };
        }
    }

    fn receive(&mut self) -> Result<(u16, Vec<u8>), Error> {
        let mut start = [0];
        while start != [MESSAGE_START] {
            read_reply(&mut self.link, &mut start, "jtag2updi command")?;
        }
        let mut header = [0; 7];
        read_reply(&mut self.link, &mut header, "jtag2updi command")?;
        let [sequence_low, sequence_high, size @ .., token] = header;
        let length = u32::from_le_bytes(size) as usize;
        if token != TOKEN || length > MAX_BODY_BYTES {
            return Err(Error::FlashFailed("malformed jtag2updi reply".to_owned()));
        }
        let mut body = vec![0; length + 2];
        read_reply(&mut self.link, &mut body, "jtag2updi command")?;
        let sequence = u16::from_le_bytes([sequence_low, sequence_high]);
        let received = body.split_off(length);
        if encode(sequence, &body)[8 + length..] != received {
            return Err(Error::FlashFailed("corrupted jtag2updi reply".to_owned()));
        }
        Ok((sequence, body))
    }
}

impl<L: Read + Write> UpdiTool for Jtag2Updi<L> {
    fn enter_programming(&mut self) -> Result<(), Error> {
        let mut descriptor = vec![0; DESCRIPTOR_BYTES];
        descriptor[DESCRIPTOR_FLASH_PAGE] = AVR_PAGE_BYTES as u8;
        descriptor[DESCRIPTOR_EEPROM_PAGE] = EEPROM_PAGE_BYTES;
        self.command(&[&[SET_DEVICE_DESCRIPTOR], &descriptor[..]].concat(), RESPONSE_OK)?;
        self.command(&[ENTER_PROGMODE], RESPONSE_OK).map(drop)
    }

    fn erase_page(&mut self, address: u32) -> Result<(), Error> {
        let mut command = vec![ERASE, ERASE_APP_PAGE];
        command.extend((u32::from(FLASH_BASE) + address).to_le_bytes());
        self.command(&command, RESPONSE_OK).map(drop)
    }

    fn write_page(&mut self, page: &Page) -> Result<(), Error> {
        let mut command = memory_command(WRITE_MEMORY, page.address, page.data.len());
        command.extend(&page.data);
        self.command(&command, RESPONSE_OK).map(drop)
    }

    fn read(&mut self, address: u32, length: usize) -> Result<Vec<u8>, Error> {
        self.command(&memory_command(READ_MEMORY, address, length), RESPONSE_MEMORY)
    }

    fn sign_off(&mut self) -> Result<(), Error> {
        self.command(&[SIGN_OFF], RESPONSE_OK).map(drop)
    }
}

fn memory_command(command: u8, address: u32, length: usize) -> Vec<u8> {
    let mut bytes = vec![command, MEMORY_FLASH];
    bytes.extend((length as u32).to_le_bytes());
    bytes.extend((u32::from(FLASH_BASE) + address).to_le_bytes());
    bytes
}

fn encode(sequence: u16, body: &[u8]) -> Vec<u8> {
    let mut message = vec![MESSAGE_START];
    message.extend(sequence.to_le_bytes());
    message.extend((body.len() as u32).to_le_bytes());
    message.push(TOKEN);
    message.extend(body);
    message.extend(crc16(&message).to_le_bytes());
    message
}

/// CRC-16/MCRF4XX: reflected 0x1021, initial value 0xFFFF, no final XOR.
fn crc16(bytes: &[u8]) -> u16 {
    bytes.iter().fold(0xFFFF, |crc, byte| {
        (0..8).fold(crc ^ u16::from(*byte), |crc, _| (crc >> 1) ^ (0x8408 * (crc & 1)))
    })
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::io;

    use super::*;
    use crate::backends::updi::program;
    use crate::reporter::Reporter;

    /// Emulates JTAG2.cpp: flash is addressed in UPDI data space and needs programming mode.
    struct FakeAdapter {
        memory: Vec<u8>,
        page_bytes: usize,
        programming: bool,
        output: VecDeque<u8>,
    }

    impl FakeAdapter {
        fn execute(&mut self, body: &[u8]) -> Vec<u8> {
            let address = || usize::from(u16::from_le_bytes([body[6], body[7]]));
            let length = || usize::from(u16::from_le_bytes([body[2], body[3]]));
            match body[0] {
                SET_DEVICE_DESCRIPTOR => {
                    self.page_bytes = usize::from(u16::from_le_bytes([body[244], body[245]]));
                }
                ENTER_PROGMODE => self.programming = true,
                SIGN_OFF => self.programming = false,
                ERASE if self.programming && body[1] == 0x04 => {
                    let start = usize::from(u16::from_le_bytes([body[2], body[3]]));
                    self.memory[start..][..self.page_bytes].fill(0xFF);
                }
                WRITE_MEMORY if self.programming && length() == self.page_bytes => {
                    assert!(self.memory[address()..][..length()].iter().all(|&b| b == 0xFF));
                    self.memory[address()..][..length()].copy_from_slice(&body[10..]);
                }
                READ_MEMORY if self.programming => {
                    return [&[RESPONSE_MEMORY], &self.memory[address()..][..length()]].concat();
                }
                _ => return vec![0xAA],
            }
            vec![RESPONSE_OK]
        }
    }

    impl Write for FakeAdapter {
        fn write(&mut self, message: &[u8]) -> io::Result<usize> {
            let (payload, crc) = message.split_at(message.len() - 2);
            assert_eq!(crc16(payload).to_le_bytes(), crc);
            let sequence = u16::from_le_bytes([message[1], message[2]]);
            let reply = self.execute(&payload[8..]);
            self.output.extend(encode(sequence, &reply));
            Ok(message.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Read for FakeAdapter {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.output.is_empty() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            self.output.read(buffer)
        }
    }

    #[test]
    fn programs_flash_at_its_data_space_address() {
        // Reference check value of CRC-16/MCRF4XX.
        assert_eq!(crc16(b"123456789"), 0x6F91);

        let link = FakeAdapter {
            memory: vec![0; 0x1_0000],
            page_bytes: 0,
            programming: false,
            output: VecDeque::from(vec![0x00, 0x55]),
        };
        let mut tool = Jtag2Updi { link, sequence: 0 };
        let pages = [0, 0x0200, 0xBF80].map(|address| Page { address, data: (0..128).collect() });
        tool.enter_programming().unwrap();
        program(&mut tool, &pages, true, &mut Reporter::new(|_| {})).unwrap();
        tool.sign_off().unwrap();

        for page in pages {
            let at = 0x4000 + page.address as usize;
            assert_eq!(tool.link.memory[at..at + 128], page.data);
        }
        assert_eq!(tool.link.memory[0x4280], 0);
        assert_eq!(tool.link.memory[0x1400..0x1500], [0; 256]);
        assert!(!tool.link.programming);
    }
}
