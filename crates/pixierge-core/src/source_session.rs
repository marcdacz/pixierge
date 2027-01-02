//! Serialised lifecycle for source selections owned by one document.

use std::collections::HashSet;
use std::sync::Arc;

use crate::scoped_source::ScopedSource;

#[derive(Clone)]
pub struct Source {
    pub id: String,
    pub display_name: String,
    pub access: Arc<ScopedSource>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SessionError {
    InvalidRequest,
    PickerBusy,
    Superseded,
    Cancelled,
    Expired,
}

struct Pending {
    request_id: String,
    generation: u64,
}

pub struct SourceSession {
    generation: u64,
    panel_open: bool,
    pending: Option<Pending>,
    candidate: Option<(String, u64, Source)>,
    active: Option<(String, Source)>,
    used_requests: HashSet<String>,
    superseded: HashSet<String>,
    cancelled: HashSet<u64>,
}

impl Default for SourceSession {
    fn default() -> Self {
        Self::new()
    }
}

impl SourceSession {
    pub fn new() -> Self {
        Self {
            generation: 0,
            panel_open: false,
            pending: None,
            candidate: None,
            active: None,
            used_requests: HashSet::new(),
            superseded: HashSet::new(),
            cancelled: HashSet::new(),
        }
    }

    pub fn begin(&mut self, request_id: &str) -> Result<u64, SessionError> {
        validate_request(request_id)?;
        if self.panel_open {
            return Err(SessionError::PickerBusy);
        }
        if !self.used_requests.insert(request_id.to_owned()) {
            return Err(SessionError::InvalidRequest);
        }
        if let Some(pending) = self.pending.take() {
            self.superseded.insert(pending.request_id);
        }
        self.generation = self.generation.wrapping_add(1);
        self.candidate = None;
        self.pending = Some(Pending {
            request_id: request_id.to_owned(),
            generation: self.generation,
        });
        self.panel_open = true;
        Ok(self.generation)
    }

    pub fn is_pending(&self, generation: u64) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|pending| pending.generation == generation)
    }

    pub fn panel_closed(&mut self) {
        self.panel_open = false;
    }

    pub fn selected(&mut self, generation: u64, source: Source) -> Result<(), SessionError> {
        let pending = self
            .pending
            .as_ref()
            .ok_or_else(|| self.terminal(generation))?;
        if pending.generation != generation {
            return Err(self.terminal(generation));
        }
        self.candidate = Some((pending.request_id.clone(), generation, source));
        Ok(())
    }

    pub fn terminal(&self, generation: u64) -> SessionError {
        if self.cancelled.contains(&generation) {
            SessionError::Cancelled
        } else {
            SessionError::Superseded
        }
    }

    pub fn finish_cancel(&mut self, generation: u64) -> bool {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.generation == generation)
        {
            self.pending = None;
            self.candidate = None;
            true
        } else {
            false
        }
    }

    pub fn cancel(&mut self, request_id: &str) -> Result<bool, SessionError> {
        validate_request(request_id)?;
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.request_id == request_id)
        {
            if let Some(pending) = self.pending.take() {
                self.cancelled.insert(pending.generation);
            }
            self.candidate = None;
            return Ok(true);
        }
        Ok(false)
    }

    pub fn activate(&mut self, request_id: &str, source_id: &str) -> Result<Source, SessionError> {
        validate_request(request_id)?;
        if let Some((active_request, active)) = &self.active {
            if active_request == request_id && active.id == source_id {
                return Ok(active.clone());
            }
        }
        if self.superseded.contains(request_id) {
            return Err(SessionError::Superseded);
        }
        let (candidate_request, generation, candidate) =
            self.candidate.as_ref().ok_or(SessionError::Expired)?;
        if candidate_request != request_id || *generation != self.generation {
            return Err(SessionError::Expired);
        }
        if candidate.id != source_id {
            return Err(SessionError::Expired);
        }
        let source = candidate.clone();
        self.active = Some((request_id.to_owned(), source.clone()));
        self.candidate = None;
        self.pending = None;
        Ok(source)
    }

    pub fn active(&self, source_id: &str) -> Result<Arc<ScopedSource>, SessionError> {
        self.active
            .as_ref()
            .filter(|(_, source)| source.id == source_id)
            .map(|(_, source)| Arc::clone(&source.access))
            .ok_or(SessionError::Expired)
    }

    pub fn release(&mut self, source_id: &str) {
        if self
            .candidate
            .as_ref()
            .is_some_and(|(_, _, source)| source.id == source_id)
        {
            self.candidate = None;
            self.pending = None;
        }
        if self
            .active
            .as_ref()
            .is_some_and(|(_, source)| source.id == source_id)
        {
            self.active = None;
        }
    }

    pub fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.pending = None;
        self.candidate = None;
        self.active = None;
        self.used_requests.clear();
        self.superseded.clear();
        self.cancelled.clear();
    }
}

fn validate_request(request_id: &str) -> Result<(), SessionError> {
    if request_id.is_empty()
        || request_id.len() > 64
        || !request_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(SessionError::InvalidRequest);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_session_cancel_reused_request_id_is_not_matched() {
        let mut session = SourceSession::new();
        let first = session.begin("first").unwrap();
        session.panel_closed();
        assert!(session.finish_cancel(first));
        let replacement = session.begin("replacement").unwrap();
        session.panel_closed();
        assert_eq!(session.begin("first"), Err(SessionError::InvalidRequest));
        assert_eq!(session.cancel("first"), Ok(false));
        assert!(session.is_pending(replacement));
        session.invalidate();
        assert!(session.begin("first").is_ok());
    }

    #[test]
    fn source_session_cancel_while_panel_open_keeps_panel_busy() {
        let mut session = SourceSession::new();
        let first = session.begin("first").unwrap();
        assert_eq!(session.cancel("first"), Ok(true));
        assert_eq!(session.begin("second"), Err(SessionError::PickerBusy));
        session.panel_closed();
        assert_ne!(session.begin("second").unwrap(), first);
        assert_eq!(session.terminal(first), SessionError::Cancelled);
        assert_eq!(session.cancel("first"), Ok(false));
    }

    #[test]
    fn source_session_activate_superseded_candidate_cannot_replace_active_source() {
        use std::fs;
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-session-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let make_source = |id: &str| Source {
            id: id.to_owned(),
            display_name: "Pictures".to_owned(),
            access: Arc::new(ScopedSource::open(&root).unwrap()),
        };
        let mut session = SourceSession::new();
        let a = session.begin("a").unwrap();
        session.panel_closed();
        session.selected(a, make_source("one")).unwrap();
        session.activate("a", "one").unwrap();
        let b = session.begin("b").unwrap();
        session.panel_closed();
        session.selected(b, make_source("two")).unwrap();
        assert!(matches!(
            session.activate("unknown", "two"),
            Err(SessionError::Expired)
        ));
        let c = session.begin("c").unwrap();
        assert!(session.active("one").is_ok());
        assert!(matches!(
            session.activate("b", "two"),
            Err(SessionError::Superseded)
        ));
        assert!(matches!(
            session.selected(b, make_source("late")),
            Err(SessionError::Superseded)
        ));
        session.panel_closed();
        session.selected(c, make_source("three")).unwrap();
        session.release("three");
        assert!(matches!(
            session.activate("c", "three"),
            Err(SessionError::Expired)
        ));
        let d = session.begin("d").unwrap();
        session.panel_closed();
        session.selected(d, make_source("three")).unwrap();
        session.activate("d", "three").unwrap();
        assert!(session.active("one").is_err());
        assert!(session.active("three").is_ok());
        std::fs::write(root.join("one.jpg"), b"test").unwrap();
        let admitted_read = session.active("three").unwrap();
        session.release("three");
        assert!(session.active("three").is_err());
        assert_eq!(admitted_read.read_count(&["one.jpg".into()], 4).unwrap(), 4);
        drop(session);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn source_session_selected_after_new_request_stays_cancelled() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-cancel-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let source = Source {
            id: "late".into(),
            display_name: "Pictures".into(),
            access: Arc::new(ScopedSource::open(&root).unwrap()),
        };
        let mut session = SourceSession::new();
        let first = session.begin("first").unwrap();
        session.panel_closed();
        session.cancel("first").unwrap();
        session.begin("second").unwrap();
        assert!(matches!(
            session.selected(first, source),
            Err(SessionError::Cancelled)
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn source_session_invalidate_prevents_reuse_and_keeps_panel_occupied() {
        let mut session = SourceSession::new();
        session.begin("first").unwrap();
        session.invalidate();
        assert_eq!(session.begin("second"), Err(SessionError::PickerBusy));
        session.panel_closed();
        assert!(session.begin("second").is_ok());
        assert_eq!(session.begin("bad id"), Err(SessionError::InvalidRequest));
    }
}
