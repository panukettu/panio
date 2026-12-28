//! NDJSON wire contract. `PROTOCOL.md` documents it for `packages/flasher`; keep both in sync.

use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::ErrorCode;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Board {
    #[serde(rename = "pico")]
    Pico,
    #[serde(rename = "picow")]
    Picow,
    #[serde(rename = "pico2")]
    Pico2,
    #[serde(rename = "pico2w")]
    Pico2w,
    #[serde(rename = "pico-lipo")]
    PicoLipo,
    #[serde(rename = "maker-pi-pico-mini-w")]
    MakerPiPicoMiniW,
    #[serde(rename = "feather-rp2040")]
    FeatherRp2040,
    #[serde(rename = "beetle-rp2350")]
    BeetleRp2350,
    #[serde(rename = "ws-rp2040-round")]
    WsRp2040Round,
    #[serde(rename = "esp32")]
    Esp32,
    #[serde(rename = "m5stickc-plus2")]
    M5stickcPlus2,
    #[serde(rename = "esp32-s3")]
    Esp32S3,
    #[serde(rename = "xiao-esp32-s3")]
    XiaoEsp32S3,
    #[serde(rename = "esp32-s3-n16r8")]
    Esp32S3N16R8,
    #[serde(rename = "esp32-s3-supermini")]
    Esp32S3Supermini,
    #[serde(rename = "esp32-c3")]
    Esp32C3,
    #[serde(rename = "esp32-c3-supermini")]
    Esp32C3Supermini,
    #[serde(rename = "esp32-c3-oled")]
    Esp32C3Oled,
    #[serde(rename = "esp32-c6")]
    Esp32C6,
    #[serde(rename = "esp32-c6-supermini")]
    Esp32C6Supermini,
    #[serde(rename = "esp32-c5")]
    Esp32C5,
    #[serde(rename = "arduino-nano")]
    ArduinoNano,
    #[serde(rename = "arduino-micro")]
    ArduinoMicro,
    #[serde(rename = "arduino-uno-v2")]
    ArduinoUnoV2,
}

impl fmt::Display for Board {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.serialize(f)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FlashProtocol {
    Uf2Picoboot,
    Espflash,
    Stk500v1,
    Avr109,
    Updi,
}

impl fmt::Display for FlashProtocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.serialize(f)
    }
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
pub enum Command {
    Detect(DetectRequest),
    Flash(FlashRequest),
    Monitor(MonitorRequest),
    Reset(ResetRequest),
    Version,
    Stop,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DetectRequest {
    #[serde(default)]
    pub board: Option<Board>,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlashRequest {
    pub board: Board,
    pub protocol: FlashProtocol,
    pub artifact: PathBuf,
    #[serde(default)]
    pub port: Option<String>,
    #[serde(default)]
    pub baud: Option<u32>,
    #[serde(default, rename = "flashBytes")]
    pub flash_bytes: Option<u32>,
    #[serde(default = "enabled")]
    pub verify: bool,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MonitorRequest {
    pub port: String,
    #[serde(default)]
    pub baud: Option<u32>,
    #[serde(default = "enabled")]
    pub reconnect: bool,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResetRequest {
    pub protocol: FlashProtocol,
    pub port: String,
}

fn enabled() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Event {
    Ports { ports: Vec<PortInfo> },
    Progress { stage: Stage, percent: u8, message: String },
    FlashComplete { bytes: usize, duration_ms: u64, port: String },
    SerialState { connected: bool, port: String },
    SerialData { timestamp_ms: u64, line: String },
    ResetComplete { port: String },
    Version { version: String },
    Error { code: ErrorCode, message: String },
    Done { ok: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Reset,
    Connect,
    Erase,
    Write,
    Verify,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PortKind {
    Serial,
    Uf2Volume,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortInfo {
    pub port: String,
    pub kind: PortKind,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
    pub serial_number: Option<String>,
    pub board_hints: Vec<Board>,
}
