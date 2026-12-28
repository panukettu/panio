use std::fs;
use std::path::{Path, PathBuf};

use serialport::{SerialPortInfo, SerialPortType, UsbPortInfo};

use crate::error::Error;
use crate::protocol::{Board, PortInfo, PortKind};

const VID_ATMEL: u16 = 0x03EB;
const VID_FTDI: u16 = 0x0403;
const VID_SILABS: u16 = 0x10C4;
const VID_WCH: u16 = 0x1A86;
const VID_ARDUINO: u16 = 0x2341;
const VID_ADAFRUIT: u16 = 0x239A;
const VID_SEEED: u16 = 0x2886;
const VID_ARDUINO_ORG: u16 = 0x2A03;
const VID_RASPBERRY_PI: u16 = 0x2E8A;
const VID_ESPRESSIF: u16 = 0x303A;

pub const MEDBG: (u16, u16) = (VID_ATMEL, 0x2145);
pub const ESP_USB_JTAG: (u16, u16) = (VID_ESPRESSIF, 0x1001);

const UF2_INFO_FILE: &str = "INFO_UF2.TXT";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rp2Chip {
    Rp2040,
    Rp2350,
}

impl Rp2Chip {
    /// USB identity of the BOOTSEL bootrom.
    pub fn bootsel_id(self) -> (u16, u16) {
        match self {
            Self::Rp2040 => (VID_RASPBERRY_PI, 0x0003),
            Self::Rp2350 => (VID_RASPBERRY_PI, 0x000F),
        }
    }

    /// `Board-ID` in `INFO_UF2.TXT`, also the volume label.
    pub fn volume_label(self) -> &'static str {
        match self {
            Self::Rp2040 => "RPI-RP2",
            Self::Rp2350 => "RP2350",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Uf2Volume {
    pub path: PathBuf,
    pub chip: Rp2Chip,
}

pub fn ports(board: Option<Board>) -> Result<Vec<PortInfo>, Error> {
    let mut ports: Vec<PortInfo> =
        serialport::available_ports()?.into_iter().filter(is_callout).map(serial_port).collect();
    ports.extend(uf2_volumes().into_iter().map(volume_port));
    if let Some(board) = board {
        ports.retain(|port| port.board_hints.contains(&board));
    }
    ports.sort_by(|a, b| a.port.cmp(&b.port));
    Ok(ports)
}

/// The one serial port that can be `board`, or an error naming the candidates.
pub fn resolve_serial(board: Board) -> Result<String, Error> {
    let mut names: Vec<String> = ports(Some(board))?
        .into_iter()
        .filter(|port| port.kind == PortKind::Serial)
        .map(|port| port.port)
        .collect();
    match names.len() {
        0 => Err(Error::PortNotFound(format!("no serial port looks like {board}"))),
        1 => Ok(names.remove(0)),
        _ => Err(Error::PortNotFound(format!(
            "several ports could be {board}, pass one explicitly: {}",
            names.join(", ")
        ))),
    }
}

pub fn usb_info(name: &str) -> Option<UsbPortInfo> {
    // Resolves /dev/serial/by-id style links to the enumerated device node.
    let resolved = if cfg!(unix) { fs::canonicalize(name).ok() } else { None };
    let device = resolved.as_deref().and_then(Path::to_str).unwrap_or(name);
    serialport::available_ports().ok()?.into_iter().find(|port| port.port_name == device).and_then(
        |port| match port.port_type {
            SerialPortType::UsbPort(usb) => Some(usb),
            _ => None,
        },
    )
}

pub fn usb_id(name: &str) -> Option<(u16, u16)> {
    usb_info(name).map(|usb| (usb.vid, usb.pid))
}

/// Native-USB firmware can wait for DTR. On UART bridges and ESP USB-JTAG it drives the boot strap.
pub fn waits_for_dtr(id: (u16, u16)) -> bool {
    matches!(
        id,
        (VID_RASPBERRY_PI | VID_ARDUINO | VID_ARDUINO_ORG, _)
            | (VID_ADAFRUIT, 0x80F1 | 0x80F2)
            | (VID_SEEED, 0x0056)
    )
}

pub fn is_caterina(name: &str) -> bool {
    matches!(usb_id(name), Some((VID_ARDUINO | VID_ARDUINO_ORG, 0x0037 | 0x0237)))
}

pub fn uf2_volumes() -> Vec<Uf2Volume> {
    mount_points()
        .into_iter()
        .filter_map(|path| Some(Uf2Volume { chip: volume_chip(&path)?, path }))
        .collect()
}

/// `None` when `path` is not a mounted RP2 bootloader volume.
pub fn volume_chip(path: &Path) -> Option<Rp2Chip> {
    let info = fs::read_to_string(path.join(UF2_INFO_FILE)).ok()?;
    let board_id = info.lines().find_map(|line| line.strip_prefix("Board-ID:"))?.trim();
    [Rp2Chip::Rp2040, Rp2Chip::Rp2350]
        .into_iter()
        .find(|chip| board_id.starts_with(chip.volume_label()))
}

fn board_hints(vid: u16, pid: u16) -> &'static [Board] {
    use Board::*;
    match (vid, pid) {
        (VID_SEEED, 0x0056) => &[XiaoEsp32S3],
        (VID_ADAFRUIT, 0x80F1 | 0x80F2) => &[FeatherRp2040],
        (VID_RASPBERRY_PI, 0x1002) => &[], // 4 MiB Pico LiPo
        (VID_RASPBERRY_PI, 0x1003) => &[PicoLipo],
        (VID_RASPBERRY_PI, 0x0003 | 0x000A) => {
            &[Pico, Picow, PicoLipo, MakerPiPicoMiniW, FeatherRp2040, WsRp2040Round]
        }
        (VID_RASPBERRY_PI, 0x0009 | 0x000F) => &[Pico2, Pico2w, BeetleRp2350],
        // Picoprobe and Debug Probe are programmers, not targets.
        (VID_RASPBERRY_PI, 0x0004 | 0x000C) => &[],
        (VID_RASPBERRY_PI, _) => &[
            Pico,
            Picow,
            Pico2,
            Pico2w,
            PicoLipo,
            MakerPiPicoMiniW,
            FeatherRp2040,
            WsRp2040Round,
            BeetleRp2350,
        ],
        (VID_ESPRESSIF, _) => &[
            Esp32S3,
            Esp32C3,
            Esp32C6,
            Esp32C5,
            Esp32C3Supermini,
            Esp32C3Oled,
            Esp32C6Supermini,
            XiaoEsp32S3,
            Esp32S3N16R8,
            Esp32S3Supermini,
        ],
        (VID_SILABS | VID_WCH | VID_FTDI, _) => {
            &[Esp32S3, Esp32C3, Esp32C6, Esp32C5, ArduinoNano, Esp32S3N16R8, Esp32, M5stickcPlus2]
        }
        (VID_ARDUINO | VID_ARDUINO_ORG, 0x0037 | 0x0237 | 0x8037 | 0x8237) => &[ArduinoMicro],
        MEDBG => &[ArduinoUnoV2],
        _ => &[],
    }
}

/// macOS lists every device twice; opening the `tty.` twin blocks until carrier detect.
fn is_callout(port: &SerialPortInfo) -> bool {
    !(cfg!(target_os = "macos") && port.port_name.starts_with("/dev/tty."))
}

fn serial_port(port: SerialPortInfo) -> PortInfo {
    let usb = match port.port_type {
        SerialPortType::UsbPort(usb) => Some(usb),
        _ => None,
    };
    PortInfo {
        port: port.port_name,
        kind: PortKind::Serial,
        vid: usb.as_ref().map(|usb| usb.vid),
        pid: usb.as_ref().map(|usb| usb.pid),
        board_hints: usb.as_ref().map_or(&[][..], |usb| board_hints(usb.vid, usb.pid)).to_vec(),
        manufacturer: usb.as_ref().and_then(|usb| usb.manufacturer.clone()),
        product: usb.as_ref().and_then(|usb| usb.product.clone()),
        serial_number: usb.and_then(|usb| usb.serial_number),
    }
}

fn volume_port(volume: Uf2Volume) -> PortInfo {
    let (vid, pid) = volume.chip.bootsel_id();
    PortInfo {
        port: volume.path.display().to_string(),
        kind: PortKind::Uf2Volume,
        vid: Some(vid),
        pid: Some(pid),
        manufacturer: Some("Raspberry Pi".to_owned()),
        product: Some(volume.chip.volume_label().to_owned()),
        serial_number: None,
        board_hints: board_hints(vid, pid).to_vec(),
    }
}

#[cfg(windows)]
fn mount_points() -> Vec<PathBuf> {
    ('D'..='Z').map(|letter| PathBuf::from(format!("{letter}:\\"))).collect()
}

/// Matches on the label first, so unrelated (possibly hung) mounts are never touched.
#[cfg(unix)]
fn mount_points() -> Vec<PathBuf> {
    let roots: Vec<PathBuf> = if cfg!(target_os = "macos") {
        vec![PathBuf::from("/Volumes")]
    } else {
        let mut roots = vec![PathBuf::from("/media")];
        roots.extend(children(Path::new("/media")));
        roots.extend(children(Path::new("/run/media")));
        roots
    };
    roots
        .iter()
        .flat_map(|root| children(root))
        .filter(|path| {
            path.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
                [Rp2Chip::Rp2040, Rp2Chip::Rp2350]
                    .iter()
                    .any(|chip| name.starts_with(chip.volume_label()))
            })
        })
        .collect()
}

#[cfg(unix)]
fn children(directory: &Path) -> Vec<PathBuf> {
    fs::read_dir(directory)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hints(vid: u16, pid: u16) -> Vec<String> {
        board_hints(vid, pid).iter().map(Board::to_string).collect()
    }

    #[test]
    fn board_specific_ids_give_a_single_hint() {
        assert_eq!(hints(0x2886, 0x0056), ["xiao-esp32-s3"]);
        assert_eq!(hints(0x239A, 0x80F1), ["feather-rp2040"]);
        assert_eq!(hints(0x239A, 0x80F2), ["feather-rp2040"]);
        assert_eq!(hints(0x2341, 0x8037), ["arduino-micro"]);
        assert_eq!(hints(0x03EB, 0x2145), ["arduino-uno-v2"]);
    }

    #[test]
    fn only_the_16_mib_pico_lipo_is_a_supported_target() {
        assert!(hints(0x2E8A, 0x1002).is_empty());
        assert_eq!(hints(0x2E8A, 0x1003), ["pico-lipo"]);
    }

    #[test]
    fn monitor_raises_dtr_only_for_known_native_usb_devices() {
        assert!(waits_for_dtr((0x2E8A, 0x1002)));
        assert!(waits_for_dtr((0x2341, 0x8037)));
        assert!(waits_for_dtr((0x2A03, 0x8037)));
        assert!(waits_for_dtr((0x239A, 0x80F1)));
        assert!(waits_for_dtr((0x239A, 0x80F2)));
        assert!(waits_for_dtr((0x2886, 0x0056)));
        assert!(!waits_for_dtr((0x239A, 0xFFFF)));
        assert!(!waits_for_dtr((0x2886, 0xFFFF)));
        assert!(!waits_for_dtr((0x10C4, 0xEA60)));
        assert!(!waits_for_dtr(ESP_USB_JTAG));
    }

    #[test]
    fn shared_esp_ids_keep_existing_candidates_first() {
        assert_eq!(
            hints(0x303A, 0x1001),
            [
                "esp32-s3",
                "esp32-c3",
                "esp32-c6",
                "esp32-c5",
                "esp32-c3-supermini",
                "esp32-c3-oled",
                "esp32-c6-supermini",
                "xiao-esp32-s3",
                "esp32-s3-n16r8",
                "esp32-s3-supermini"
            ]
        );
    }

    #[test]
    fn unknown_product_ids_hint_the_s3_supermini_only_on_native_esp_usb() {
        assert_eq!(hints(0x303A, 0xFFFF), hints(0x303A, 0x1001));
        for vid in [VID_SILABS, VID_WCH, VID_FTDI] {
            assert!(!board_hints(vid, 0xFFFF).contains(&Board::Esp32S3Supermini));
        }
    }

    #[test]
    fn uart_bridges_include_classic_esp32_boards_after_existing_candidates() {
        for (vid, pid) in [
            (0x10C4, 0xEA60),
            (0x1A86, 0x55D4),
            (0x1A86, 0x55D3),
            (0x1A86, 0x7523),
            (0x0403, 0x6001),
        ] {
            assert_eq!(
                hints(vid, pid),
                [
                    "esp32-s3",
                    "esp32-c3",
                    "esp32-c6",
                    "esp32-c5",
                    "arduino-nano",
                    "esp32-s3-n16r8",
                    "esp32",
                    "m5stickc-plus2"
                ]
            );
        }
    }

    #[test]
    fn rp2_ids_distinguish_chip_families_and_exclude_debug_probes() {
        for pid in [0x0003, 0x000A] {
            assert_eq!(
                hints(0x2E8A, pid),
                [
                    "pico",
                    "picow",
                    "pico-lipo",
                    "maker-pi-pico-mini-w",
                    "feather-rp2040",
                    "ws-rp2040-round"
                ]
            );
        }
        assert_eq!(hints(0x2E8A, 0x000F), ["pico2", "pico2w", "beetle-rp2350"]);
        assert!(hints(0x2E8A, 0x000C).is_empty());
        assert_eq!(
            hints(0x2E8A, 0xFFFF),
            [
                "pico",
                "picow",
                "pico2",
                "pico2w",
                "pico-lipo",
                "maker-pi-pico-mini-w",
                "feather-rp2040",
                "ws-rp2040-round",
                "beetle-rp2350"
            ]
        );
    }
}
