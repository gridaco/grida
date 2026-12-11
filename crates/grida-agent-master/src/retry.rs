use agent_kit_core::authority::{AuthorityBinding, GrantSelection};
use agent_kit_core::inference::{
    DispatchEvidence, FailureKind, InferenceFailure, InferenceOutcome, InferenceRetry,
    InferenceStatus, PreparedRequest, ProviderBinding, RetryEligibility,
};
use agent_kit_core::turn::{OperationInput, OperationOutcome, TurnState};
use agent_kit_core::{Error, ErrorKind, OperationId, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::hash::{BuildHasher, RandomState};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MIN_DELAY_MS: u64 = 250;
const MAX_DELAY_MS: u64 = 5_000;
pub(super) const ADMISSION_WAIT_LIMIT: Duration = Duration::from_millis(MAX_DELAY_MS);

/// Durable reservation for the failed request's provider, scope and grants.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Reservation {
    pub(super) step: u32,
    pub(super) not_before_ms: u64,
    binding: ProviderBinding,
    grants: GrantSelection,
}

impl Reservation {
    pub(super) fn admission_retry(
        step: u32,
        request: &PreparedRequest,
        grants: &GrantSelection,
        inference: &InferenceOutcome,
    ) -> Option<Self> {
        Self::new(step, request, grants, admission_retry_delay(inference)?)
    }

    fn new(
        step: u32,
        request: &PreparedRequest,
        grants: &GrantSelection,
        delay: u64,
    ) -> Option<Self> {
        Some(Self {
            step,
            not_before_ms: now_ms()?.checked_add(delay)?,
            binding: request.binding().clone(),
            grants: grants.clone(),
        })
    }

    pub(super) fn delay(&self, grants: &GrantSelection, ceiling: Duration) -> Result<Duration> {
        if grants.grants != self.grants.grants
            || !same_scope(&grants.authority, &self.grants.authority)
        {
            return Err(authority_changed());
        }
        let now = now_ms().ok_or_else(clock_unavailable)?;
        let remaining = Duration::from_millis(self.not_before_ms.saturating_sub(now));
        if remaining > ceiling || ceiling.is_zero() {
            return Err(Error::new(
                ErrorKind::LimitExceeded,
                "admitted_wait_deadline",
            ));
        }
        Ok(remaining)
    }

    pub(super) fn verify_request(&self, request: &PreparedRequest) -> Result<()> {
        let binding = request.binding();
        if binding.provider != self.binding.provider
            || !same_scope(&binding.authority, &self.binding.authority)
        {
            return Err(authority_changed());
        }
        Ok(())
    }
}

/// Observable progress through retries of a transient provider failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProviderRetryProgress {
    pub not_before_ms: u64,
    /// The retry number, starting at one after the original request.
    pub attempt: u32,
    pub max_attempts: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum FailurePath {
    #[serde(alias = "http")]
    Request,
    #[serde(alias = "stream")]
    Sampling,
}

#[derive(Clone, Copy)]
struct RetryLimits {
    request: u32,
    sampling: u32,
}

impl RetryLimits {
    const DEFAULT: Self = Self {
        request: 4,
        sampling: 5,
    };

    fn for_path(self, path: FailurePath) -> u32 {
        match path {
            FailurePath::Request => self.request,
            FailurePath::Sampling => self.sampling,
        }
    }
}

#[derive(Clone, Copy)]
struct RetryChoice {
    path: FailurePath,
    attempt: u32,
    eligibility: RetryEligibility,
}

impl RetryChoice {
    fn delay(self, advice: Option<u64>, jitter: u64, limit: Duration) -> Option<u64> {
        let milliseconds = match (self.eligibility, advice) {
            (_, Some(advice)) => advice,
            (RetryEligibility::Backoff, None) => {
                let base = 200 * (1_u64 << (self.attempt - 1));
                base * jitter / 10_000
            }
            (RetryEligibility::ServerDirected, None) => return None,
        };
        (!limit.is_zero() && Duration::from_millis(milliseconds) <= limit).then_some(milliseconds)
    }
}

pub(super) struct RetryBasis<'a> {
    pub(super) step: u32,
    pub(super) origin: OperationId,
    pub(super) request: &'a PreparedRequest,
    pub(super) grants: &'a GrantSelection,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ProviderRetry {
    reservation: Reservation,
    path: FailurePath,
    attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<OperationId>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct ProviderRecovery {
    #[serde(alias = "http_retries")]
    request_retries: u32,
    #[serde(alias = "stream_retries")]
    sampling_retries: u32,
    pending: Option<ProviderRetry>,
    /// Interrupted requests in the current retry sequence.
    interrupted: BTreeSet<OperationId>,
    /// A later request completed the inference work under a new identity.
    /// Usage evidence stays attached to each original attempt.
    pub(super) recovered: BTreeSet<OperationId>,
}

impl ProviderRecovery {
    pub(super) fn is_empty(&self) -> bool {
        self.request_retries == 0
            && self.sampling_retries == 0
            && self.pending.is_none()
            && self.interrupted.is_empty()
            && self.recovered.is_empty()
    }

    /// Before new work a retry must have a retained due time and authority.
    pub(super) fn pending(&self, step: u32) -> Option<&Reservation> {
        self.retry(step).map(|retry| &retry.reservation)
    }

    fn retry(&self, step: u32) -> Option<&ProviderRetry> {
        self.pending
            .as_ref()
            .filter(|retry| retry.reservation.step == step)
    }

    pub(super) fn reuses_request(&self, step: u32) -> bool {
        self.retry(step)
            .is_some_and(|retry| retry.path == FailurePath::Request && retry.origin.is_some())
    }

    pub(super) fn pending_outcome<'a>(
        &self,
        step: u32,
        state: &'a TurnState,
    ) -> Option<&'a InferenceOutcome> {
        let operation = self.retry(step)?.origin.as_ref()?;
        match state.operations().get(operation)?.outcome()? {
            OperationOutcome::Inference(inference) => Some(inference),
            _ => None,
        }
    }

    /// A different input needs its own sampling authorization and budget.
    pub(super) fn resample_changed_input(
        &mut self,
        step: u32,
        state: &TurnState,
        grants: &GrantSelection,
        wait_limit: Duration,
    ) -> Result<()> {
        let invalid = || Error::new(ErrorKind::InvalidState, "retry_origin_missing");
        let retry = self.retry(step).ok_or_else(invalid)?;
        retry.reservation.delay(grants, wait_limit)?;
        let origin = retry.origin.clone().ok_or_else(invalid)?;
        let failure = self
            .pending_outcome(step, state)
            .and_then(|outcome| outcome.failure.as_ref())
            .ok_or_else(invalid)?;
        let rejected = || Error::new(ErrorKind::Conflict, "retry_input_changed");
        let choice = self
            .choose(
                failure.retry.ok_or_else(rejected)?,
                false,
                RetryLimits::DEFAULT,
            )
            .ok_or_else(rejected)?;
        let mut reservation = retry.reservation.clone();
        // Server advice is the same for both scopes. Keep its original due
        // time. Without advice the sampling retry uses its own backoff.
        if failure.retry_after_ms.is_none() {
            let delay = choice
                .delay(None, jitter(&origin), wait_limit)
                .ok_or_else(rejected)?;
            let due = now_ms()
                .and_then(|now| now.checked_add(delay))
                .ok_or_else(clock_unavailable)?;
            reservation.not_before_ms = reservation.not_before_ms.max(due);
        }
        self.accept_choice(choice);
        self.pending = Some(ProviderRetry {
            reservation,
            path: choice.path,
            attempt: choice.attempt,
            origin: Some(origin),
        });
        Ok(())
    }

    pub(super) fn progress(&self, step: u32) -> Option<ProviderRetryProgress> {
        let retry = self.retry(step)?;
        Some(ProviderRetryProgress {
            not_before_ms: retry.reservation.not_before_ms,
            attempt: retry.attempt,
            max_attempts: RetryLimits::DEFAULT.for_path(retry.path),
        })
    }

    /// A reserved replacement can use verified tool evidence while the failed
    /// inference still has unknown usage and awaits a successful successor.
    pub(super) fn retains_evidence_at(&self, step: u32, operation: &OperationId) -> bool {
        self.recovered.contains(operation)
            || self.pending(step).is_some() && self.interrupted.contains(operation)
    }

    pub(super) fn finish_attempt(&mut self, recovered: bool) {
        self.pending = None;
        if recovered {
            self.request_retries = 0;
            self.sampling_retries = 0;
            self.recovered.append(&mut self.interrupted);
        }
    }

    pub(super) fn schedule(
        &mut self,
        basis: RetryBasis<'_>,
        inference: &InferenceOutcome,
        reuses_request: bool,
        wait_limit: Duration,
    ) -> Option<FailurePath> {
        if !matches!(
            inference.status,
            InferenceStatus::Failed | InferenceStatus::Interrupted
        ) {
            return None;
        }
        let failure = inference.failure.as_ref()?;
        let choice = self.choose(failure.retry?, reuses_request, RetryLimits::DEFAULT)?;
        let delay = choice.delay(failure.retry_after_ms, jitter(&basis.origin), wait_limit)?;
        let reservation = Reservation::new(basis.step, basis.request, basis.grants, delay)?;
        self.accept_choice(choice);
        self.pending = Some(ProviderRetry {
            reservation,
            path: choice.path,
            attempt: choice.attempt,
            origin: Some(basis.origin.clone()),
        });
        if inference.status == InferenceStatus::Interrupted {
            self.interrupted.insert(basis.origin);
        }
        Some(choice.path)
    }

    fn choose(
        &self,
        evidence: InferenceRetry,
        reuses_request: bool,
        limits: RetryLimits,
    ) -> Option<RetryChoice> {
        if reuses_request
            && let Some(eligibility) = evidence.request
            && self.request_retries < limits.request
        {
            return Some(RetryChoice {
                path: FailurePath::Request,
                attempt: self.request_retries + 1,
                eligibility,
            });
        }
        let eligibility = evidence.sampling?;
        (self.sampling_retries < limits.sampling).then_some(RetryChoice {
            path: FailurePath::Sampling,
            attempt: self.sampling_retries + 1,
            eligibility,
        })
    }

    fn accept_choice(&mut self, choice: RetryChoice) {
        match choice.path {
            FailurePath::Request => self.request_retries = choice.attempt,
            FailurePath::Sampling => {
                self.request_retries = 0;
                self.sampling_retries = choice.attempt;
            }
        }
    }
}

pub(super) fn unresolved_tool_effects(state: &TurnState) -> bool {
    state.operations().values().any(|operation| {
        matches!(operation.record.input, OperationInput::Tool(_))
            && (operation.outcome().is_none() || operation.is_uncertain())
    })
}

fn jitter(origin: &OperationId) -> u64 {
    // Spread retries in the same delay band without another dependency.
    9_000 + RandomState::new().hash_one(origin) % 2_001
}

fn same_scope(current: &AuthorityBinding, captured: &AuthorityBinding) -> bool {
    // A reopened host issues a new live binding. New dispatch still requires
    // that exact live request/grant pair and runtime authorization.
    current.principal == captured.principal && current.scope == captured.scope
}

pub(super) fn admission_retry_delay(inference: &InferenceOutcome) -> Option<u64> {
    let InferenceFailure {
        kind,
        retry_after_ms,
        dispatch: Some(DispatchEvidence::RejectedBeforeExecution),
        ..
    } = inference.failure.as_ref()?
    else {
        return None;
    };
    if inference.status != InferenceStatus::Failed
        || !inference.messages.is_empty()
        || !inference.usage.is_empty()
    {
        return None;
    }
    let delay = match kind {
        FailureKind::RateLimit => (*retry_after_ms)?.max(MIN_DELAY_MS),
        FailureKind::Transient => MIN_DELAY_MS,
        _ => return None,
    };
    (delay <= MAX_DELAY_MS).then_some(delay)
}

fn now_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn authority_changed() -> Error {
    Error::new(ErrorKind::Conflict, "retry_authority_changed")
}

fn clock_unavailable() -> Error {
    Error::new(ErrorKind::Unavailable, "retry_clock_unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kit_core::{BindingId, GrantId, PrincipalId, ProviderId, ScopeId};

    #[test]
    fn a_transient_retry_requires_proof_that_execution_could_not_start() {
        let refused = Some(DispatchEvidence::RejectedBeforeExecution);
        for (status, kind, evidence, delay) in [
            (
                InferenceStatus::Failed,
                FailureKind::Transient,
                refused,
                Some(MIN_DELAY_MS),
            ),
            (InferenceStatus::Failed, FailureKind::Transient, None, None),
            (
                InferenceStatus::Interrupted,
                FailureKind::Transient,
                refused,
                None,
            ),
            (
                InferenceStatus::Failed,
                FailureKind::Authentication,
                refused,
                None,
            ),
        ] {
            let outcome = InferenceOutcome {
                status,
                messages: Vec::new(),
                usage: Vec::new(),
                failure: Some(InferenceFailure {
                    kind,
                    dispatch: evidence,
                    code: "fixture".into(),
                    retry_after_ms: None,
                    source: None,
                    retry: None,
                }),
                receipt: None,
                terminal_receipt: None,
            };
            assert_eq!(admission_retry_delay(&outcome), delay);
        }
    }

    #[test]
    fn request_exhaustion_can_use_sampling_budget_and_start_a_fresh_request_budget() {
        use FailurePath::{Request, Sampling};

        let limits = RetryLimits {
            request: 2,
            sampling: 2,
        };
        let eligible = InferenceRetry {
            request: Some(RetryEligibility::Backoff),
            sampling: Some(RetryEligibility::ServerDirected),
        };
        let mut recovery = ProviderRecovery::default();
        let mut physical_requests = 1;
        for (path, attempt) in [
            (Request, 1),
            (Request, 2),
            (Sampling, 1),
            (Request, 1),
            (Request, 2),
            (Sampling, 2),
            (Request, 1),
            (Request, 2),
        ] {
            let choice = recovery.choose(eligible, true, limits).unwrap();
            assert_eq!((choice.path, choice.attempt), (path, attempt));
            assert_eq!(
                choice.delay(Some(50), 10_000, Duration::from_secs(1)),
                Some(50)
            );
            recovery.accept_choice(choice);
            physical_requests += 1;
        }
        assert_eq!(physical_requests, 9);
        assert!(recovery.choose(eligible, true, limits).is_none());
        recovery.finish_attempt(true);
        assert_eq!(recovery.choose(eligible, true, limits).unwrap().attempt, 1);
    }

    #[test]
    fn a_changed_basis_uses_sampling_and_advice_must_fit_its_deadline() {
        let limits = RetryLimits::DEFAULT;
        let eligible = InferenceRetry {
            request: Some(RetryEligibility::Backoff),
            sampling: Some(RetryEligibility::ServerDirected),
        };
        let recovery = ProviderRecovery::default();
        let choice = recovery.choose(eligible, false, limits).unwrap();
        assert_eq!(choice.path, FailurePath::Sampling);
        let wait_limit = Duration::from_millis(5_500);
        assert_eq!(choice.delay(None, 10_000, wait_limit), None);
        assert_eq!(choice.delay(Some(5_500), 10_000, wait_limit), Some(5_500));
        assert_eq!(choice.delay(Some(5_501), 10_000, wait_limit), None);

        let choice = recovery.choose(eligible, true, limits).unwrap();
        assert_eq!(choice.path, FailurePath::Request);
        assert_eq!(choice.delay(None, 9_000, wait_limit), Some(180));
        assert_eq!(choice.delay(None, 11_000, wait_limit), Some(220));
    }

    #[test]
    fn a_retry_does_not_take_a_different_grant_under_the_same_scope() {
        let authority = AuthorityBinding {
            principal: PrincipalId::new("principal").unwrap(),
            binding: BindingId::new("live").unwrap(),
            scope: ScopeId::new("scope").unwrap(),
        };
        let mut grants = GrantSelection {
            authority: authority.clone(),
            grants: vec![GrantId::new("original").unwrap()],
        };
        let retry = Reservation {
            step: 1,
            not_before_ms: 0,
            binding: ProviderBinding {
                provider: ProviderId::new("fixture").unwrap(),
                authority,
            },
            grants: grants.clone(),
        };
        grants.authority.binding = BindingId::new("reopened").unwrap();
        assert_eq!(
            retry.delay(&grants, ADMISSION_WAIT_LIMIT).unwrap(),
            Duration::ZERO
        );
        grants.grants = vec![GrantId::new("different").unwrap()];
        assert_eq!(
            retry.delay(&grants, ADMISSION_WAIT_LIMIT).unwrap_err().code,
            "retry_authority_changed"
        );
    }

    #[test]
    fn a_retained_http_retry_without_a_prepared_replacement_resumes_its_original_wait() {
        let retained = serde_json::json!({
            "http_retries": 1,
            "stream_retries": 0,
            "pending": {
                "reservation": {
                    "step": 2,
                    "not_before_ms": 1500,
                    "binding": {
                        "provider": "fixture",
                        "authority": {"principal": "principal", "binding": "live", "scope": "scope"},
                    },
                    "grants": {
                        "authority": {"principal": "principal", "binding": "live", "scope": "scope"},
                        "grants": [],
                    },
                },
                "path": "http",
                "attempt": 1,
            },
            "interrupted": [],
            "recovered": [],
        });
        let recovery: ProviderRecovery = serde_json::from_value(retained).unwrap();
        assert_eq!(
            recovery.progress(2),
            Some(ProviderRetryProgress {
                not_before_ms: 1500,
                attempt: 1,
                max_attempts: 4,
            })
        );
        assert!(!recovery.reuses_request(2));
    }
}
