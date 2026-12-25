use std::collections::BTreeMap;

const DATA: u8 = 0x00;
const END_OF_FILE: u8 = 0x01;
const EXTENDED_SEGMENT: u8 = 0x02;
const START_SEGMENT: u8 = 0x03;
const EXTENDED_LINEAR: u8 = 0x04;
const START_LINEAR: u8 = 0x05;

const ERASED: u8 = 0xFF;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum HexError {
    #[error("line {0}: record does not start with ':'")]
    MissingColon(usize),
    #[error("line {0}: invalid hex digits")]
    InvalidDigits(usize),
    #[error("line {0}: record length does not match its byte count")]
    LengthMismatch(usize),
    #[error("line {0}: checksum mismatch")]
    ChecksumMismatch(usize),
    #[error("line {line}: unsupported record type {kind:#04x}")]
    UnsupportedRecord { line: usize, kind: u8 },
    #[error("line {line}: address {address:#x} is defined twice")]
    Overlap { line: usize, address: u32 },
    #[error("line {0}: record after end-of-file")]
    TrailingRecord(usize),
    #[error("missing end-of-file record")]
    MissingEndOfFile,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Page {
    pub address: u32,
    pub data: Vec<u8>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct HexImage {
    bytes: BTreeMap<u32, u8>,
}

impl HexImage {
    pub fn parse(text: &str) -> Result<Self, HexError> {
        let mut image = Self::default();
        let mut base = Base::Linear(0);
        let mut ended = false;
        for (index, text) in text.lines().enumerate() {
            let line = index + 1;
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            if ended {
                return Err(HexError::TrailingRecord(line));
            }
            let record = Record::parse(text, line)?;
            match record.kind {
                DATA => image.insert(&record, base, line)?,
                END_OF_FILE => ended = true,
                EXTENDED_SEGMENT => base = Base::Segment(u32::from(record.word(line)?) << 4),
                EXTENDED_LINEAR => base = Base::Linear(u32::from(record.word(line)?) << 16),
                // Entry points; avr-objcopy emits one when code is not linked at 0.
                START_SEGMENT | START_LINEAR => {}
                kind => return Err(HexError::UnsupportedRecord { line, kind }),
            }
        }
        if ended {
            Ok(image)
        } else {
            Err(HexError::MissingEndOfFile)
        }
    }

    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// First address past the highest byte, or 0 when empty.
    pub fn end(&self) -> u32 {
        self.bytes.last_key_value().map_or(0, |(address, _)| address.saturating_add(1))
    }

    /// Size-aligned pages holding at least one byte, in address order; gaps read as erased flash.
    pub fn pages(&self, size: usize) -> Vec<Page> {
        let mut pages: Vec<Page> = Vec::new();
        for (&address, &byte) in &self.bytes {
            let offset = address as usize % size;
            let start = address - offset as u32;
            match pages.last_mut() {
                Some(page) if page.address == start => page.data[offset] = byte,
                _ => {
                    let mut data = vec![ERASED; size];
                    data[offset] = byte;
                    pages.push(Page { address: start, data });
                }
            }
        }
        pages
    }

    fn insert(&mut self, record: &Record, base: Base, line: usize) -> Result<(), HexError> {
        for (index, &byte) in record.data.iter().enumerate() {
            let address = base.address(record.offset, index as u16);
            if self.bytes.insert(address, byte).is_some() {
                return Err(HexError::Overlap { line, address });
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy)]
enum Base {
    Segment(u32),
    Linear(u32),
}

impl Base {
    fn address(self, offset: u16, index: u16) -> u32 {
        match self {
            // Segment offsets wrap inside their 64 KiB window.
            Self::Segment(base) => base + u32::from(offset.wrapping_add(index)),
            Self::Linear(base) => base.wrapping_add(u32::from(offset) + u32::from(index)),
        }
    }
}

struct Record {
    offset: u16,
    kind: u8,
    data: Vec<u8>,
}

impl Record {
    fn parse(text: &str, line: usize) -> Result<Self, HexError> {
        let digits = text.strip_prefix(':').ok_or(HexError::MissingColon(line))?;
        let bytes = decode(digits).ok_or(HexError::InvalidDigits(line))?;
        let [count, high, low, kind, rest @ ..] = bytes.as_slice() else {
            return Err(HexError::LengthMismatch(line));
        };
        if rest.len() != usize::from(*count) + 1 {
            return Err(HexError::LengthMismatch(line));
        }
        if bytes.iter().fold(0u8, |sum, byte| sum.wrapping_add(*byte)) != 0 {
            return Err(HexError::ChecksumMismatch(line));
        }
        Ok(Self {
            offset: u16::from_be_bytes([*high, *low]),
            kind: *kind,
            data: rest[..rest.len() - 1].to_vec(),
        })
    }

    fn word(&self, line: usize) -> Result<u16, HexError> {
        let bytes = self.data.as_slice().try_into().map_err(|_| HexError::LengthMismatch(line))?;
        Ok(u16::from_be_bytes(bytes))
    }
}

fn decode(digits: &str) -> Option<Vec<u8>> {
    let digits = digits.as_bytes();
    if digits.len() % 2 != 0 {
        return None;
    }
    digits.chunks_exact(2).map(|pair| Some(nibble(pair[0])? << 4 | nibble(pair[1])?)).collect()
}

fn nibble(digit: u8) -> Option<u8> {
    char::from(digit).to_digit(16).map(|value| value as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EOF: &str = ":00000001FF\n";

    fn parse(records: &str) -> Result<HexImage, HexError> {
        HexImage::parse(&format!("{records}{EOF}"))
    }

    fn bytes(image: &HexImage) -> Vec<(u32, u8)> {
        image.bytes.iter().map(|(address, byte)| (*address, *byte)).collect()
    }

    #[test]
    fn parses_avr_objcopy_output() {
        let image =
            parse(":100000000C945C000C946E000C946E000C946E00CA\r\n:02001000AABB89\r\n").unwrap();
        assert_eq!(image.len(), 18);
        assert_eq!(image.end(), 0x12);
        assert_eq!(bytes(&image)[..4], [(0, 0x0C), (1, 0x94), (2, 0x5C), (3, 0x00)]);
        assert_eq!(bytes(&image)[16..], [(0x10, 0xAA), (0x11, 0xBB)]);
    }

    #[test]
    fn accepts_lowercase_digits_and_blank_lines() {
        assert_eq!(bytes(&parse("\n:02001000aabb89\n\n").unwrap()), [(0x10, 0xAA), (0x11, 0xBB)]);
    }

    #[test]
    fn extended_segment_shifts_by_four_and_wraps_inside_the_segment() {
        let image = parse(":020000021200EA\n:02FFFF001122CD\n").unwrap();
        assert_eq!(bytes(&image), [(0x12000, 0x22), (0x21FFF, 0x11)]);
    }

    #[test]
    fn extended_linear_sets_the_upper_half_and_carries_across_64k() {
        let image = parse(":020000040001F9\n:02FFFF001122CD\n").unwrap();
        assert_eq!(bytes(&image), [(0x1FFFF, 0x11), (0x20000, 0x22)]);
    }

    #[test]
    fn ignores_entry_point_records() {
        let image = parse(":0400000300000200F7\n:0400000500000200F5\n:0100000055AA\n").unwrap();
        assert_eq!(bytes(&image), [(0, 0x55)]);
    }

    #[test]
    fn pages_are_aligned_padded_and_skip_untouched_flash() {
        let image = parse(":02007F0011224C\n:0102000033CA\n").unwrap();
        let pages = image.pages(128);
        assert_eq!(pages.iter().map(|page| page.address).collect::<Vec<_>>(), [0, 128, 512]);
        assert!(pages.iter().all(|page| page.data.len() == 128));
        assert_eq!((pages[0].data[126], pages[0].data[127]), (0xFF, 0x11));
        assert_eq!((pages[1].data[0], pages[1].data[1]), (0x22, 0xFF));
        assert_eq!((pages[2].data[0], pages[2].data[127]), (0x33, 0xFF));
    }

    #[test]
    fn empty_image_has_no_pages() {
        let image = parse("").unwrap();
        assert_eq!((image.len(), image.end(), image.pages(128).len()), (0, 0, 0));
    }

    #[test]
    fn rejects_malformed_records() {
        let cases = [
            ("0100000055AA\n", HexError::MissingColon(1)),
            (":01000000G5AA\n", HexError::InvalidDigits(1)),
            (":0100000055A\n", HexError::InvalidDigits(1)),
            (":010000\n", HexError::LengthMismatch(1)),
            (":0200000055A9\n", HexError::LengthMismatch(1)),
            (":0100000055AB\n", HexError::ChecksumMismatch(1)),
            (":0100000400FB\n", HexError::LengthMismatch(1)),
            (":00000006FA\n", HexError::UnsupportedRecord { line: 1, kind: 6 }),
            (":0100000055AA\n:0100000055AA\n", HexError::Overlap { line: 2, address: 0 }),
        ];
        for (records, expected) in cases {
            assert_eq!(parse(records), Err(expected), "{records:?}");
        }
    }

    #[test]
    fn requires_exactly_one_trailing_end_of_file() {
        assert_eq!(HexImage::parse(":0100000055AA\n"), Err(HexError::MissingEndOfFile));
        assert_eq!(parse(":00000001FF\n"), Err(HexError::TrailingRecord(2)));
    }
}
