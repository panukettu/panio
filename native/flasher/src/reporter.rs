use crate::protocol::{Event, Stage};

/// Event sink for one command.
pub struct Reporter {
    sink: Box<dyn FnMut(Event)>,
    last_progress: Option<(Stage, u8)>,
}

impl Reporter {
    pub fn new(sink: impl FnMut(Event) + 'static) -> Self {
        Self { sink: Box::new(sink), last_progress: None }
    }

    pub fn emit(&mut self, event: Event) {
        (self.sink)(event);
    }

    /// Emits progress only when the whole-number percentage of a stage changes.
    pub fn progress(&mut self, stage: Stage, message: &str, done: usize, total: usize) {
        let percent = (done * 100 / total.max(1)).min(100) as u8;
        if self.last_progress == Some((stage, percent)) {
            return;
        }
        self.last_progress = Some((stage, percent));
        self.emit(Event::Progress { stage, percent, message: message.to_owned() });
    }
}
