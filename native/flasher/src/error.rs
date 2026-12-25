use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    PortNotFound,
    OpenFailed,
    SyncFailed,
    FlashFailed,
    ProtocolError,
    InvalidArtifact,
    IoError,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    PortNotFound(String),
    #[error("{0}")]
    OpenFailed(String),
    #[error("{0}")]
    SyncFailed(String),
    #[error("{0}")]
    FlashFailed(String),
    #[error("{0}")]
    Protocol(String),
    #[error("{0}")]
    InvalidArtifact(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Serial(#[from] serialport::Error),
    #[error("{0}")]
    Hid(#[from] hidapi::HidError),
}

impl Error {
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::PortNotFound(_) => ErrorCode::PortNotFound,
            Self::OpenFailed(_) => ErrorCode::OpenFailed,
            Self::SyncFailed(_) => ErrorCode::SyncFailed,
            Self::FlashFailed(_) => ErrorCode::FlashFailed,
            Self::Protocol(_) => ErrorCode::ProtocolError,
            Self::InvalidArtifact(_) => ErrorCode::InvalidArtifact,
            Self::Io(_) | Self::Serial(_) | Self::Hid(_) => ErrorCode::IoError,
        }
    }
}
