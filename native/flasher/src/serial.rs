use std::io;
use std::path::Path;
use std::thread;
use std::time::Duration;

use serialport::SerialPort;

use crate::error::Error;

#[cfg(unix)]
pub type Port = serialport::TTYPort;
#[cfg(windows)]
pub type Port = serialport::COMPort;

const TOUCH_BAUD: u32 = 1200;
const TOUCH_SETTLE: Duration = Duration::from_millis(500);

pub fn exists(name: &str) -> bool {
    if cfg!(windows) {
        serialport::available_ports()
            .is_ok_and(|ports| ports.iter().any(|port| port.port_name == name))
    } else {
        Path::new(name).exists()
    }
}

/// `timeout` bounds how long a single read waits for its first byte.
pub fn open(name: &str, baud: u32, timeout: Duration) -> Result<Port, Error> {
    if !exists(name) {
        return Err(Error::PortNotFound(format!("{name} does not exist")));
    }
    serialport::new(name, baud)
        .timeout(timeout)
        .open_native()
        .map_err(|error| Error::OpenFailed(format!("cannot open {name}: {error}")))
}

/// Opening at 1200 baud and dropping DTR asks native-USB firmware to reboot into its bootloader.
pub fn touch_1200(name: &str) -> Result<(), Error> {
    match open(name, TOUCH_BAUD, Duration::from_millis(100)) {
        Ok(mut port) => {
            // The board may already be gone, which is the point of the touch.
            let _ = port.write_data_terminal_ready(false);
            Ok(())
        }
        Err(Error::OpenFailed(message)) => {
            // Boards that reset on the baud change can vanish before `open` returns.
            thread::sleep(TOUCH_SETTLE);
            if exists(name) {
                Err(Error::OpenFailed(message))
            } else {
                Ok(())
            }
        }
        Err(error) => Err(error),
    }
}

/// Sets both lines in one transition so reset circuits never see an intermediate state.
#[cfg(unix)]
pub fn set_lines(port: &mut Port, dtr: bool, rts: bool) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let fd = port.as_raw_fd();
    let mut lines: libc::c_int = 0;
    // SAFETY: `fd` is owned by `port` and TIOCMGET writes one c_int.
    if unsafe { libc::ioctl(fd, libc::TIOCMGET, &mut lines) } < 0 {
        return Err(io::Error::last_os_error());
    }
    for (asserted, line) in [(dtr, libc::TIOCM_DTR), (rts, libc::TIOCM_RTS)] {
        if asserted {
            lines |= line;
        } else {
            lines &= !line;
        }
    }
    // SAFETY: `fd` is owned by `port` and TIOCMSET reads one c_int.
    if unsafe { libc::ioctl(fd, libc::TIOCMSET, &lines) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
pub fn set_lines(port: &mut Port, dtr: bool, rts: bool) -> io::Result<()> {
    port.write_data_terminal_ready(dtr)?;
    port.write_request_to_send(rts)?;
    // usbser.sys only transmits an RTS change once DTR is written again.
    port.write_data_terminal_ready(dtr)?;
    Ok(())
}
