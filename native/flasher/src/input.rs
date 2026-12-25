use std::collections::VecDeque;
use std::io::{self, BufRead};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use crate::error::Error;
use crate::protocol::Command;

type Line = Result<Command, Error>;

/// Commands read from stdin, in order. A closed stdin counts as a stop request.
pub struct Input {
    lines: Receiver<Line>,
    queued: VecDeque<Line>,
}

impl Input {
    pub fn from_stdin() -> Self {
        let (sender, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in io::stdin().lock().lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                let command =
                    serde_json::from_str(&line).map_err(|error| Error::Protocol(error.to_string()));
                if sender.send(command).is_err() {
                    return;
                }
            }
        });
        Self { lines, queued: VecDeque::new() }
    }

    pub fn next(&mut self) -> Option<Line> {
        self.queued.pop_front().or_else(|| self.lines.recv().ok())
    }

    /// Waits up to `timeout` for a stop; other commands stay queued for `next`.
    pub fn stop_within(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            match self.lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(Ok(Command::Stop)) | Err(RecvTimeoutError::Disconnected) => return true,
                Ok(other) => self.queued.push_back(other),
                Err(RecvTimeoutError::Timeout) => return false,
            }
        }
    }
}
