//! Original shared execution ownership and admission, extracted from the
//! interpreter and expansion adapters. Feature orchestration stays above this layer.
use crate::executor::{Budget, Cancel, yield_now};
use futures::{
    FutureExt,
    future::{Either, LocalBoxFuture, Ready, ready},
};
use shell_parser::limits::{ExecutionBudget, ExecutionLimits};
use std::{
    cell::{Cell, OnceCell, RefCell},
    future::Future,
    mem::{size_of, size_of_val},
    ops::Deref,
    pin::Pin,
    rc::{Rc, Weak},
    sync::{Arc, atomic::AtomicBool},
    task::{Context as TaskContext, Poll},
    time::Duration,
};

pub(crate) const RESOURCE_STATUS: i32 = -1000;
pub(crate) type ResultFuture<'a, T> = Frame<'a, Result<T, Error>>;

const MAX_EVAL_DEPTH: usize = 16;
const MAX_EXECUTION_DEPTH: usize = 256;

pub(crate) type Frame<'a, T> = Either<Ready<T>, LocalBoxFuture<'a, T>>;

pin_project_lite::pin_project! {
    struct Admitted<F> {
        #[pin]
        future: F,
        allocation: Option<Allocation>,
    }
}

impl<F: Future> Future for Admitted<F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, context: &mut TaskContext<'_>) -> Poll<Self::Output> {
        #[cfg(test)]
        {
            let marker = 0u8;
            crate::executor::observation::measure_poll(&marker);
        }
        let this = self.project();
        match this.future.poll(context) {
            Poll::Ready(value) => {
                drop(this.allocation.take());
                Poll::Ready(value)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

struct Shared {
    storage: StorageBudget,
    source_bytes: usize,
    /// Bytes retained by currently active boxed execution frames. This is an
    /// active-memory bound, so a loop may keep running after each iteration's
    /// frame has been dropped instead of spending a cumulative parser budget.
    execution: StorageBudget,
}

pub(crate) trait Evictable {
    /// Release cached reservations when ordinary admission needs headroom.
    /// Returns `false` if the entry is actively in use and must stay registered.
    fn evict(&self) -> bool;
}

const MAX_EVICTABLE_CACHES: usize = 64;

struct BudgetInner {
    remaining: Cell<usize>,
    caches: RefCell<Vec<Weak<dyn Evictable>>>,
    #[cfg(test)]
    observation: MemoryObservation,
}

impl std::fmt::Debug for BudgetInner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BudgetInner")
            .field("remaining", &self.remaining.get())
            .finish()
    }
}

#[derive(Clone, Debug)]
pub(crate) struct StorageBudget(Rc<BudgetInner>);
#[cfg(test)]
#[derive(Debug)]
struct MemoryObservation {
    limit: usize,
    peak: Cell<usize>,
}

impl StorageBudget {
    pub(crate) fn new(bytes: usize) -> Self {
        Self(Rc::new(BudgetInner {
            remaining: Cell::new(bytes),
            caches: RefCell::new(Vec::new()),
            #[cfg(test)]
            observation: MemoryObservation {
                limit: bytes,
                peak: Cell::new(0),
            },
        }))
    }

    pub(crate) fn available(&self) -> usize {
        self.0.remaining.get()
    }

    pub(crate) fn register_cache(&self, cache: Weak<dyn Evictable>) -> bool {
        let mut caches = self.0.caches.borrow_mut();
        if caches.len() >= MAX_EVICTABLE_CACHES {
            caches.retain(|entry| entry.strong_count() > 0);
            if caches.len() >= MAX_EVICTABLE_CACHES {
                return false;
            }
        }
        caches.push(cache);
        true
    }

    fn evict_caches(&self, needed: usize) {
        let mut kept = Vec::new();
        while self.0.remaining.get() < needed {
            let next = self.0.caches.borrow_mut().pop();
            let Some(weak) = next else {
                break;
            };
            if let Some(cache) = weak.upgrade()
                && !cache.evict()
            {
                kept.push(weak);
            }
        }
        if !kept.is_empty() {
            self.0.caches.borrow_mut().extend(kept);
        }
    }

    #[inline]
    fn reserve(&self, bytes: usize) -> Result<(), i32> {
        if self.0.remaining.get() < bytes {
            self.evict_caches(bytes);
        }
        let remaining = self.0.remaining.get().checked_sub(bytes).ok_or(2)?;
        self.0.remaining.set(remaining);
        self.record_peak();
        Ok(())
    }

    pub(crate) fn admit(&self, bytes: usize) -> Result<StorageAllocation, i32> {
        self.reserve(bytes)?;
        Ok(StorageAllocation {
            budget: self.clone(),
            bytes,
        })
    }
    fn record_peak(&self) {
        #[cfg(test)]
        self.0.observation.peak.set(
            self.0
                .observation
                .peak
                .get()
                .max(self.0.observation.limit - self.0.remaining.get()),
        );
    }
    #[cfg(test)]
    pub(crate) fn observation(&self) -> (usize, usize) {
        (
            self.0.observation.limit - self.0.remaining.get(),
            self.0.observation.peak.get(),
        )
    }
}

#[derive(Debug)]
pub(crate) struct StorageAllocation {
    budget: StorageBudget,
    bytes: usize,
}

impl StorageAllocation {
    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }
    pub(crate) fn grow(&mut self, bytes: usize) -> Result<(), i32> {
        let total = self.bytes.checked_add(bytes).ok_or(2)?;
        self.budget.reserve(bytes)?;
        self.bytes = total;
        Ok(())
    }
    pub(crate) fn resize(&mut self, bytes: usize) -> Result<(), i32> {
        if bytes > self.bytes {
            self.grow(bytes - self.bytes)?;
        } else {
            self.budget
                .0
                .remaining
                .set(self.budget.0.remaining.get() + self.bytes - bytes);
            self.bytes = bytes;
        }
        Ok(())
    }
    pub(crate) fn fork(&self) -> Result<Self, i32> {
        self.budget.admit(self.bytes)
    }
    /// Move up to `bytes` of `source`'s existing reservation to this ticket.
    /// The shared budget is unchanged, so this cannot fail.
    pub(crate) fn take_from(&mut self, source: &mut Self, bytes: usize) {
        debug_assert!(Rc::ptr_eq(&self.budget.0, &source.budget.0));
        let moved = bytes.min(source.bytes);
        source.bytes -= moved;
        self.bytes += moved;
    }
}

impl Drop for StorageAllocation {
    #[inline]
    fn drop(&mut self) {
        self.budget
            .0
            .remaining
            .set(self.budget.0.remaining.get() + self.bytes);
    }
}

pub(crate) type RetainedStorage = Rc<StorageAllocation>;

#[derive(Clone, Debug, Default)]
pub(crate) struct ReaderLocation {
    name: Option<Rc<ReaderName>>,
    pub(crate) line_offset: usize,
}

#[derive(Debug)]
struct ReaderName {
    text: String,
    _storage: StorageAllocation,
}

impl ReaderLocation {
    pub(crate) fn file(name: String, scope: &Scope) -> Result<Self, i32> {
        let bytes = name
            .capacity()
            .checked_add(size_of::<ReaderName>() + 2 * size_of::<usize>())
            .ok_or(2)?;
        let storage = scope.admit_storage(bytes)?;
        Ok(Self {
            name: Some(Rc::new(ReaderName {
                text: name,
                _storage: storage,
            })),
            line_offset: 0,
        })
    }

    pub(crate) fn filename(&self) -> Option<&str> {
        self.name.as_ref().map(|name| name.text.as_str())
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Source {
    reader: Rc<SourceReader>,
}

#[derive(Debug)]
struct SourceReader {
    text: Box<str>,
    storage: OnceCell<RetainedStorage>,
}

impl Source {
    pub(crate) fn retained(&self) -> Option<RetainedStorage> {
        self.reader.storage.get().cloned()
    }

    /// Root inputs were borrowed during parsing. Charge their shared reader
    /// once before a stored function keeps that input past the submission.
    pub(crate) fn retain_root(&self, budget: &StorageBudget) -> Result<(), i32> {
        let storage = &self.reader.storage;
        if storage.get().is_some() {
            return Ok(());
        }
        let metadata =
            4 * size_of::<usize>() + size_of::<SourceReader>() + size_of::<StorageAllocation>();
        let bytes = self.len().checked_add(metadata).ok_or(RESOURCE_STATUS)?;
        let ticket = Rc::new(budget.admit(bytes)?);
        storage.set(ticket).map_err(|_| RESOURCE_STATUS)
    }

    pub(crate) fn root(text: &str) -> Self {
        Self {
            reader: Rc::new(SourceReader {
                text: text.into(),
                storage: OnceCell::new(),
            }),
        }
    }
}

impl Deref for Source {
    type Target = str;

    fn deref(&self) -> &str {
        &self.reader.text
    }
}

pub(crate) struct JoinedSource {
    text: String,
    storage: StorageAllocation,
}

impl JoinedSource {
    pub(crate) fn text(&self) -> &str {
        &self.text
    }

    pub(crate) fn new(text: String, storage: StorageAllocation) -> Self {
        Self { text, storage }
    }

    pub(crate) fn retain(self) -> Source {
        Source {
            reader: Rc::new(SourceReader {
                text: self.text.into_boxed_str(),
                storage: OnceCell::from(Rc::new(self.storage)),
            }),
        }
    }
}

pub(crate) struct Allocation {
    _storage: StorageAllocation,
}

impl Allocation {
    pub(crate) fn resize(&mut self, bytes: usize) -> Result<(), i32> {
        self._storage.resize(bytes)
    }
}

#[derive(Clone)]
pub(crate) struct Scope {
    shared: Rc<Shared>,
    retained: Option<RetainedStorage>,
    depth: usize,
    execution_depth: usize,
}

impl Scope {
    pub(crate) fn new(
        source_bytes: usize,
        storage: StorageBudget,
        execution: StorageBudget,
    ) -> Self {
        Self {
            shared: Rc::new(Shared {
                storage,
                source_bytes,
                execution,
            }),
            retained: None,
            depth: 0,
            execution_depth: 0,
        }
    }

    // Each input has its own parser allowance. Nested syntax within that input
    // still shares the parser's work/fuel and cancellation state.
    pub(crate) fn parser_budget(&self, probe: Option<Rc<dyn Fn() -> bool>>) -> ExecutionBudget {
        let parser = ExecutionBudget::new(
            &ExecutionLimits {
                max_input_bytes: self.shared.source_bytes,
                timeout: Duration::MAX,
                ..ExecutionLimits::default()
            },
            Arc::new(AtomicBool::new(false)),
        );
        match probe {
            Some(probe) => parser.with_cancellation_probe(probe),
            None => parser,
        }
    }

    pub(crate) fn execution_available(&self) -> usize {
        self.shared.execution.available()
    }

    pub(crate) fn register_execution_cache(&self, cache: Weak<dyn Evictable>) -> bool {
        self.shared.execution.register_cache(cache)
    }

    pub(crate) fn retained(&self) -> Option<RetainedStorage> {
        self.retained.clone()
    }

    pub(crate) fn with_retained(mut self, retained: Option<RetainedStorage>) -> Self {
        self.retained = retained;
        self
    }

    // Fixed execution allocations are charged while their boxed futures are
    // live. Source/AST copies keep their separate storage/work admission.
    // Task metadata retains its allocation until reaping. Rejection is inline,
    // including when no active execution allowance remains.
    pub(crate) fn frame<'a, T: 'a, F: Future<Output = T> + 'a>(
        &self,
        future: F,
        failure: impl FnOnce(i32) -> T,
    ) -> Frame<'a, T> {
        // The poll adapter must not move or replace F. A generic Map reserves
        // F-sized scratch while completing its state machine, even when F is
        // boxed; recursive command polling then repeats that stack reservation
        // at every level. Pin projection keeps both poll and drop in place.
        let bytes = size_of::<Admitted<F>>();
        let allocation = match self.admit_execution(bytes) {
            Ok(allocation) => allocation,
            Err(code) => return Either::Left(ready(failure(code))),
        };
        let future = Admitted {
            future,
            allocation: Some(allocation),
        };
        debug_assert_eq!(size_of_val(&future), bytes);
        Either::Right(future.boxed_local())
    }

    pub(crate) fn reader_frame<'a, T: 'a, F: Future<Output = T> + 'a>(
        &self,
        reader: impl FnOnce(Self) -> F,
        failure: impl FnOnce(i32) -> T,
    ) -> Frame<'a, T> {
        let scope = match self.enter() {
            Ok(scope) => scope,
            Err(code) => return Either::Left(ready(failure(code))),
        };
        scope.frame(reader(scope.clone()), failure)
    }

    pub(crate) fn admit_execution(&self, bytes: usize) -> Result<Allocation, i32> {
        Ok(Allocation {
            _storage: self
                .shared
                .execution
                .admit(bytes)
                .map_err(|_| RESOURCE_STATUS)?,
        })
    }

    /// Calls already cross an executor task boundary. Only structural command
    /// depth restarts there: an active eval reader remains active across calls.
    pub(crate) fn function_body(&self) -> Self {
        Self {
            execution_depth: 0,
            ..self.clone()
        }
    }

    pub(crate) fn new_task(&self) -> Self {
        Self {
            shared: self.shared.clone(),
            retained: self.retained.clone(),
            depth: 0,
            execution_depth: 0,
        }
    }

    pub(crate) fn descend(&self) -> Result<Self, i32> {
        self.deeper(MAX_EXECUTION_DEPTH, |scope| &mut scope.execution_depth)
    }

    pub(crate) fn enter(&self) -> Result<Self, i32> {
        self.deeper(MAX_EVAL_DEPTH, |scope| &mut scope.depth)
    }

    /// One level deeper on the depth `field` selects, or status 2 at `max`.
    fn deeper(&self, max: usize, field: fn(&mut Self) -> &mut usize) -> Result<Self, i32> {
        let mut next = self.clone();
        let depth = field(&mut next);
        if *depth >= max {
            return Err(2);
        }
        *depth += 1;
        Ok(next)
    }

    pub(crate) fn admit_storage(&self, bytes: usize) -> Result<StorageAllocation, i32> {
        self.shared.storage.admit(bytes)
    }

    pub(crate) async fn checkpoint(&self, budget: &mut Budget, cancel: &Cancel) -> Result<(), i32> {
        if cancel.is_cancelled() {
            return Err(130);
        }
        budget.checkpoint(cancel).await.map_err(|_| 130)
    }

    pub(crate) async fn copy_bytes(
        &self,
        bytes: usize,
        budget: &mut Budget,
        cancel: &Cancel,
    ) -> Result<(), i32> {
        for _ in 0..bytes {
            self.checkpoint(budget, cancel).await?;
        }
        Ok(())
    }
}

/// Fatal parameter errors remain distinct from ordinary unsupported/limit errors.
/// The interpreter supplies the shell environment's status and diagnostic line.
pub(crate) enum Error {
    Status(i32),
    /// The diagnostic was already emitted; abort this reader, not only a command.
    Abort(i32),
    /// A scalar write could not resolve its reference within the supported
    /// depth. Unlike an ordinary nonzero command, it ends this reader unit.
    AssignmentDepth,
    SpecialAssignment {
        name: String,
        line: Option<usize>,
    },
    BadArraySubscript {
        name: String,
        line: Option<usize>,
    },
    Readonly {
        name: String,
        line: Option<usize>,
        expansion: bool,
    },
    Arithmetic {
        message: &'static str,
        line: Option<usize>,
        expansion: bool,
    },
    ShellBoundary {
        stage: ShellBoundaryStage,
        line: Option<usize>,
    },
    BadSubstitution {
        message: &'static str,
        line: Option<usize>,
    },
    Indirect {
        name: String,
        unset: bool,
        line: Option<usize>,
    },
    Unbound {
        name: String,
        line: Option<usize>,
    },
    Parameter {
        name: String,
        message: String,
        line: Option<usize>,
    },
}
#[derive(Clone, Copy)]
pub(crate) enum ShellBoundaryStage {
    Word,
    Expansion,
}
impl Error {
    pub(crate) fn in_expansion(self) -> Self {
        match self {
            Self::Readonly { name, line, .. } => Self::Readonly {
                name,
                line,
                expansion: true,
            },
            Self::Arithmetic { message, line, .. } => Self::Arithmetic {
                message,
                line,
                expansion: true,
            },
            other => other,
        }
    }
    pub(crate) fn at_line(self, line: Option<usize>) -> Self {
        match self {
            Self::SpecialAssignment { name, .. } => Self::SpecialAssignment { name, line },
            Self::BadArraySubscript { name, .. } => Self::BadArraySubscript { name, line },
            Self::Readonly {
                name, expansion, ..
            } => Self::Readonly {
                name,
                line,
                expansion,
            },
            Self::Arithmetic {
                message, expansion, ..
            } => Self::Arithmetic {
                message,
                expansion,
                line,
            },
            Self::ShellBoundary { stage, .. } => Self::ShellBoundary { stage, line },
            Self::BadSubstitution { message, .. } => Self::BadSubstitution { message, line },
            Self::Parameter { name, message, .. } => Self::Parameter {
                name,
                message,
                line,
            },
            Self::Indirect { name, unset, .. } => Self::Indirect { name, unset, line },
            Self::Unbound { name, .. } => Self::Unbound { name, line },
            status => status,
        }
    }
}
impl From<i32> for Error {
    fn from(code: i32) -> Self {
        Self::Status(code)
    }
}

/// Command-wide cumulative work, parser, storage and field admission.
/// Temporary storage is returned only after its consumer has dropped it.
pub(crate) struct Work {
    pub(crate) remaining: usize,
    quantum: WorkQuantum,
    parse_remaining: usize,
    pub(crate) storage_remaining: usize,
    pub(crate) fields_remaining: usize,
}
impl Work {
    pub(crate) fn new(steps: usize, storage: usize, fields: usize) -> Self {
        Self {
            remaining: steps,
            quantum: WorkQuantum::default(),
            parse_remaining: steps,
            storage_remaining: storage,
            fields_remaining: fields,
        }
    }
    #[inline]
    pub(crate) fn admit_storage(&mut self, bytes: usize) -> Result<(), Error> {
        spend(&mut self.storage_remaining, bytes)
    }
    #[inline]
    pub(crate) fn storage_left(&self) -> usize {
        self.storage_remaining
    }
    /// Return storage admitted for a temporary once it has been dropped. Only
    /// freed memory: retained values stay charged for the whole command.
    #[inline]
    pub(crate) fn release_storage(&mut self, bytes: usize) {
        self.storage_remaining = self.storage_remaining.saturating_add(bytes);
    }
    #[inline]
    pub(crate) fn consume_scalar_field(&mut self) {
        self.fields_remaining = self.fields_remaining.saturating_sub(1);
    }
    pub(crate) async fn admit_parse(&mut self, bytes: usize, cancel: &Cancel) -> Result<(), Error> {
        spend(&mut self.parse_remaining, bytes)?;
        // Reserve cumulative parser work before its synchronous, nonrecursive
        // scalar-token call. No parser fuel/fallback is relied on for admission.
        self.checkpoint_steps(bytes.saturating_mul(8), cancel).await
    }
    pub(crate) async fn checkpoint(&mut self, cancel: &Cancel) -> Result<(), Error> {
        if cancel.is_cancelled() {
            return Err(130.into());
        }
        if self.remaining == 0 {
            return Err(if cancel.probe_now() { 130 } else { 2 }.into());
        }
        self.remaining -= 1;
        if self.quantum.charge(1) {
            yield_now().await;
            if cancel.probe_now() {
                return Err(130.into());
            }
        }
        Ok(())
    }
    pub(crate) fn checkpoint_steps<'a>(
        &'a mut self,
        steps: usize,
        cancel: &'a Cancel,
    ) -> impl Future<Output = Result<(), Error>> + 'a {
        self.quantum
            .checkpoint_steps(steps, &mut self.remaining, cancel)
    }
}

const WORK_QUANTUM: usize = 64;

pub(crate) struct WorkQuantum(usize);

impl Default for WorkQuantum {
    fn default() -> Self {
        Self(WORK_QUANTUM)
    }
}

impl WorkQuantum {
    #[inline]
    fn charge(&mut self, steps: usize) -> bool {
        self.0 -= steps;
        if self.0 != 0 {
            return false;
        }
        self.0 = WORK_QUANTUM;
        true
    }

    pub(crate) async fn checkpoint_steps(
        &mut self,
        mut steps: usize,
        remaining: &mut usize,
        cancel: &Cancel,
    ) -> Result<(), Error> {
        while steps != 0 {
            if cancel.is_cancelled() {
                return Err(130.into());
            }
            let count = steps.min(*remaining).min(self.0);
            if count == 0 {
                return Err(if cancel.probe_now() { 130 } else { 2 }.into());
            }
            steps -= count;
            *remaining -= count;
            if !self.charge(count) {
                continue;
            }
            yield_now().await;
            if cancel.probe_now() {
                return Err(130.into());
            }
        }
        Ok(())
    }
}
/// Spends `amount` from a fixed budget. An overdraw fails with status 2 and
/// leaves the budget unchanged.
#[inline]
pub(crate) fn spend(remaining: &mut usize, amount: usize) -> Result<(), Error> {
    *remaining = remaining.checked_sub(amount).ok_or(2)?;
    Ok(())
}

pub(crate) fn fault<T>(message: &'static str, work: &mut Work) -> Result<T, Error> {
    work.admit_storage(message.len() * 2 + 128)?;
    Err(Error::Arithmetic {
        message,
        line: None,
        expansion: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spending_charges_exactly_and_never_overdraws() {
        let mut remaining = 5;
        assert!(matches!(spend(&mut remaining, 6), Err(Error::Status(2))));
        assert_eq!(remaining, 5);
        assert!(spend(&mut remaining, 5).is_ok());
        assert_eq!(remaining, 0);
        assert!(matches!(spend(&mut remaining, 1), Err(Error::Status(2))));
        assert!(spend(&mut remaining, 0).is_ok());
        let mut work = Work::new(0, 4, 0);
        assert!(matches!(work.admit_storage(5), Err(Error::Status(2))));
        assert_eq!(work.storage_remaining, 4);
    }

    #[test]
    fn batched_work_shares_the_single_step_quantum_and_charges_to_exhaustion() {
        let cancel = Cancel::new();
        let mut work = Work::new(WORK_QUANTUM + 2, 0, 0);
        assert!(matches!(
            work.checkpoint(&cancel).now_or_never(),
            Some(Ok(()))
        ));
        {
            let mut batch = std::pin::pin!(work.checkpoint_steps(WORK_QUANTUM - 1, &cancel));
            assert!(batch.as_mut().now_or_never().is_none());
            assert!(matches!(batch.now_or_never(), Some(Ok(()))));
        }
        assert_eq!(work.remaining, 2);
        assert!(matches!(
            work.checkpoint_steps(3, &cancel).now_or_never(),
            Some(Err(Error::Status(2)))
        ));
        assert_eq!(work.remaining, 0);
    }

    #[test]
    fn batched_work_observes_cancellation_after_the_first_yield() {
        let cancel = Cancel::new();
        let mut work = Work::new(3 * WORK_QUANTUM, 0, 0);
        {
            let mut batch = std::pin::pin!(work.checkpoint_steps(2 * WORK_QUANTUM, &cancel));
            assert!(batch.as_mut().now_or_never().is_none());
            cancel.cancel();
            assert!(matches!(
                batch.now_or_never(),
                Some(Err(Error::Status(130)))
            ));
        }
        assert_eq!(work.remaining, 2 * WORK_QUANTUM);
        assert!(matches!(
            work.checkpoint_steps(0, &cancel).now_or_never(),
            Some(Ok(()))
        ));
    }

    fn run_scalar_checkpoints(work: &mut Work, steps: usize, cancel: &Cancel) -> Result<(), Error> {
        for _ in 0..steps {
            work.checkpoint(cancel).now_or_never().unwrap()?;
        }
        Ok(())
    }

    #[test]
    fn host_interrupt_beats_work_exhaustion_in_scalar_and_batched_checkpoints() {
        for batched in [false, true] {
            let probes = Rc::new(Cell::new(0usize));
            let count = probes.clone();
            let cancel = Cancel::with_probe(Rc::new(move || {
                let next = count.get() + 1;
                count.set(next);
                next >= 2
            }));
            let mut work = Work::new(8, 0, 0);
            let result = if batched {
                work.checkpoint_steps(9, &cancel).now_or_never().unwrap()
            } else {
                run_scalar_checkpoints(&mut work, 9, &cancel)
            };
            assert!(
                matches!(result, Err(Error::Status(130))),
                "batched={batched}"
            );
        }
    }

    #[test]
    fn fault_keeps_exact_message_admission_and_error_metadata() {
        let message = "division by 0";
        let bytes = message.len() * 2 + 128;
        let mut short = Work::new(1, bytes - 1, 1);
        assert!(matches!(
            fault::<()>(message, &mut short),
            Err(Error::Status(2))
        ));
        assert_eq!(short.storage_left(), bytes - 1);
        let mut exact = Work::new(1, bytes, 1);
        assert!(matches!(
            fault::<()>(message, &mut exact),
            Err(Error::Arithmetic {
                message: "division by 0",
                line: None,
                expansion: false
            })
        ));
        assert_eq!(exact.storage_left(), 0);
    }

    #[test]
    fn scope_reset_policies_keep_eval_and_structural_depth_distinct() {
        let scope = Scope::new(1024, StorageBudget::new(1024), StorageBudget::new(1024));
        let mut nested = scope.clone();
        for _ in 0..MAX_EVAL_DEPTH {
            nested = nested.enter().unwrap();
        }
        assert!(matches!(nested.enter(), Err(2)));
        for _ in 0..MAX_EXECUTION_DEPTH {
            nested = nested.descend().unwrap();
        }
        assert!(matches!(nested.descend(), Err(2)));
        let function = nested.function_body();
        assert!(matches!(function.enter(), Err(2)));
        assert_eq!(function.descend().unwrap().execution_depth, 1);
        let task = nested.new_task();
        assert_eq!(task.enter().unwrap().depth, 1);
        assert_eq!(task.descend().unwrap().execution_depth, 1);
        assert!(Rc::ptr_eq(&scope.shared, &task.shared));
    }

    #[test]
    fn reader_frame_checks_depth_before_constructing_a_future() {
        let mut scope = Scope::new(1024, StorageBudget::new(1024), StorageBudget::new(1024));
        for _ in 0..MAX_EVAL_DEPTH {
            scope = scope.enter().unwrap();
        }
        let constructed = Cell::new(false);
        let frame = scope.reader_frame(
            |_| {
                constructed.set(true);
                ready(0)
            },
            |code| code,
        );
        assert_eq!(frame.now_or_never(), Some(2));
        assert!(!constructed.get());
    }

    #[test]
    fn reader_frame_charges_and_refunds_its_pending_future() {
        let memory = StorageBudget::new(1024);
        let scope = Scope::new(1024, StorageBudget::new(1024), memory.clone());
        let frame = scope.reader_frame(
            |reader| async move {
                assert_eq!(reader.depth, 1);
                futures::future::pending::<i32>().await
            },
            |code| code,
        );
        assert!(memory.observation().0 > 0);
        assert!(frame.now_or_never().is_none());
        assert_eq!(memory.observation().0, 0);
        assert_eq!(scope.depth, 0);
    }

    #[test]
    fn stored_root_source_is_admitted_once_and_released_with_last_clone() {
        assert_eq!(size_of::<Source>(), size_of::<usize>());
        let source = Source::root("source");
        let child = source.clone();
        let bytes =
            6 + 4 * size_of::<usize>() + size_of::<SourceReader>() + size_of::<StorageAllocation>();
        let small = StorageBudget::new(bytes - 1);
        assert!(source.retain_root(&small).is_err());
        assert_eq!(small.observation().0, 0);
        let budget = StorageBudget::new(bytes);
        source.retain_root(&budget).unwrap();
        child.retain_root(&budget).unwrap();
        assert_eq!(budget.observation().0, bytes);
        drop(source);
        assert_eq!(budget.observation().0, bytes);
        drop(child);
        assert_eq!(budget.observation().0, 0);
    }

    #[test]
    fn source_clones_and_descendants_share_the_retained_owner_without_copying_text() {
        let storage = StorageBudget::new(64);
        let source = JoinedSource::new("body".to_owned(), storage.admit(64).unwrap()).retain();
        let clone = source.clone();
        assert!(Rc::ptr_eq(&source.reader, &clone.reader));
        let scope = Scope::new(1024, storage.clone(), StorageBudget::new(1024))
            .with_retained(source.retained());
        let child = scope.new_task().function_body();
        assert!(Rc::ptr_eq(
            scope.retained.as_ref().unwrap(),
            child.retained.as_ref().unwrap()
        ));
        drop(source);
        drop(clone);
        drop(scope);
        assert_eq!(storage.observation().0, 64);
        drop(child);
        assert_eq!(storage.observation().0, 0);
    }
}
