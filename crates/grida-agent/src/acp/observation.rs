//! Connection-owned observation and retirement barriers for saved chats.

use super::*;

pub(super) enum SessionObservation {
    Shared(usize),
    Replay,
}

pub(super) struct Observation {
    sessions: Arc<Mutex<ConnectionSessions>>,
    session: Option<SessionId>,
}

impl Observation {
    pub(super) fn begin(
        sessions: &Arc<Mutex<ConnectionSessions>>,
        session: Option<&SessionId>,
    ) -> Result<Self> {
        let mut state = sessions.lock().unwrap();
        if let Some(session) = session {
            state.ensure_observable(session)?;
            let observation = state
                .observing
                .entry(session.clone())
                .or_insert(SessionObservation::Shared(0));
            match observation {
                SessionObservation::Shared(count) => *count += 1,
                SessionObservation::Replay => {
                    return Err(unavailable("session_replay_in_progress"));
                }
            }
        } else {
            if !state.retiring.is_empty() {
                return Err(unavailable("session_deletion_in_progress"));
            }
            state.catalog_observers += 1;
        }
        Ok(Self {
            sessions: sessions.clone(),
            session: session.cloned(),
        })
    }

    pub(super) fn begin_replay(
        sessions: &Arc<Mutex<ConnectionSessions>>,
        session: &SessionId,
    ) -> Result<Self> {
        let mut state = sessions.lock().unwrap();
        state.ensure_observable(session)?;
        state.ensure_capacity(Some(session))?;
        if state.active.contains_key(session) {
            return Err(unavailable("session_prompt_in_progress"));
        }
        if state.observing.contains_key(session) {
            return Err(unavailable("session_observation_in_progress"));
        }
        state
            .observing
            .insert(session.clone(), SessionObservation::Replay);
        Ok(Self {
            sessions: sessions.clone(),
            session: Some(session.clone()),
        })
    }
}

impl Drop for Observation {
    fn drop(&mut self) {
        let mut state = self.sessions.lock().unwrap();
        if let Some(session) = &self.session {
            let observation = state
                .observing
                .get_mut(session)
                .expect("registered observation");
            match observation {
                SessionObservation::Shared(count) if *count > 1 => *count -= 1,
                _ => {
                    state.observing.remove(session);
                }
            }
        } else {
            state.catalog_observers -= 1;
        }
    }
}

pub(super) struct Retirement {
    sessions: Arc<Mutex<ConnectionSessions>>,
    session: SessionId,
}

impl Retirement {
    pub(super) fn begin(
        sessions: &Arc<Mutex<ConnectionSessions>>,
        session: &SessionId,
    ) -> Result<Option<Self>> {
        let mut state = sessions.lock().unwrap();
        state.ensure_observable(session)?;
        if !state.attached.contains(session) {
            return Ok(None);
        }
        Self::register(sessions, session, &mut state).map(Some)
    }

    /// Detached organizer operations can retire a verified saved identity
    /// before any client attaches it. Fence concurrent attachment as well.
    pub(super) fn begin_detached(
        sessions: &Arc<Mutex<ConnectionSessions>>,
        session: &SessionId,
    ) -> Result<Self> {
        let mut state = sessions.lock().unwrap();
        state.ensure_observable(session)?;
        Self::register(sessions, session, &mut state)
    }

    fn register(
        sessions: &Arc<Mutex<ConnectionSessions>>,
        session: &SessionId,
        state: &mut ConnectionSessions,
    ) -> Result<Self> {
        if state.active.contains_key(session)
            || state.observing.contains_key(session)
            || state.catalog_observers != 0
        {
            return Err(unavailable("session_deletion_observation_in_progress"));
        }
        state.retiring.insert(session.clone());
        Ok(Self {
            sessions: sessions.clone(),
            session: session.clone(),
        })
    }

    pub(super) fn revoke(&self) {
        self.sessions.lock().unwrap().attached.remove(&self.session);
    }
}

impl Drop for Retirement {
    fn drop(&mut self) {
        self.sessions.lock().unwrap().retiring.remove(&self.session);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retirement_and_catalog_or_session_observation_are_mutually_exclusive() {
        let session = SessionId::new("session").unwrap();
        let sessions = Arc::new(Mutex::new(ConnectionSessions::default()));
        sessions.lock().unwrap().attached.insert(session.clone());
        let catalog = Observation::begin(&sessions, None).unwrap();
        let replay = Observation::begin(&sessions, Some(&session)).unwrap();
        assert!(Retirement::begin(&sessions, &session).is_err());
        drop(catalog);
        assert!(Retirement::begin(&sessions, &session).is_err());
        drop(replay);
        let fence = Retirement::begin(&sessions, &session).unwrap().unwrap();
        assert!(Observation::begin(&sessions, None).is_err());
        assert!(Observation::begin(&sessions, Some(&session)).is_err());
        assert!(!sessions.lock().unwrap().can_deliver(&session));
        fence.revoke();
        drop(fence);
        assert!(Retirement::begin(&sessions, &session).unwrap().is_none());
    }

    #[test]
    fn replay_excludes_a_second_load_or_prompt_only_for_its_session() {
        let session = SessionId::new("session").unwrap();
        let other = SessionId::new("other").unwrap();
        let sessions = Arc::new(Mutex::new(ConnectionSessions::default()));
        let prompt = Observation::begin(&sessions, Some(&session)).unwrap();
        assert!(Observation::begin_replay(&sessions, &session).is_err());
        drop(prompt);

        let replay = Observation::begin_replay(&sessions, &session).unwrap();
        assert!(Observation::begin_replay(&sessions, &session).is_err());
        assert!(Observation::begin(&sessions, Some(&session)).is_err());
        assert!(Observation::begin(&sessions, Some(&other)).is_ok());
        drop(replay);
        assert!(Observation::begin(&sessions, Some(&session)).is_ok());
    }
}
