//! Process-host boundary. No OS subprocesses: the stand-in runs registered futures
//! on the shell executor, with the same descriptor and lifecycle contract as workers.
use crate::{
    executor::{Cancel, Executor, JoinHandle},
    io::FdTable,
};
use futures::{
    FutureExt,
    future::{LocalBoxFuture, WeakShared},
};
pub(crate) type WaitFuture = LocalBoxFuture<'static, Result<(), ProcessError>>;

use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

pub type ProcessId = u64;
pub type GroupId = u64;

fn access_path(
    cwd: &str,
    path: &str,
    traversal: Option<(&BTreeMap<String, i32>, &BTreeSet<String>)>,
) -> Result<String, i32> {
    let mut result = if path.starts_with('/') || cwd == "/" {
        String::from("/")
    } else {
        cwd.trim_end_matches('/').to_owned()
    };
    for component in path.split('/') {
        // A component must be traversable before even `.` or `..` can be
        // resolved. Lexical simplification must not bypass denied ancestors.
        if let Some((errors, directories)) = traversal {
            if let Some(errno) = errors.get(&result) {
                return Err(*errno);
            }
            // Captured cwd and its ancestors already exist. Every other
            // traversed component must belong to the fixture directory tree.
            if result != "/"
                && result != cwd
                && !cwd
                    .strip_prefix(&result)
                    .is_some_and(|rest| rest.starts_with('/'))
                && !directories.contains(&result)
            {
                return Err(44);
            }
        }
        match component {
            "" | "." => {}
            ".." => {
                if let Some(index) = result.rfind('/') {
                    result.truncate(index.max(1));
                }
            }
            component => {
                if result != "/" {
                    result.push('/');
                }
                result.push_str(component);
            }
        }
    }
    Ok(if result.is_empty() {
        "/".to_owned()
    } else {
        result
    })
}

#[derive(Clone)]
pub struct SpawnRequest {
    /// Executable selected by lookup, independent of the caller's argv[0] spelling.
    pub executable: String,
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: String,
    pub fds: FdTable,
    pub group: GroupId,
    pub parent: Option<ProcessId>,
}
/// A complete image request. Group and parent belong to the process, not its image.
pub struct ExecRequest {
    pub executable: String,
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: String,
    pub fds: FdTable,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessError {
    UnknownCommand(String),
    UnknownProcess(ProcessId),
    GroupClosed(GroupId),
    InvalidParent(ProcessId),
    InvalidSignal,
    ProcessLimit,
    Runtime(i32),
    StartFailed(i32, String),
}
impl std::fmt::Display for ProcessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownCommand(name) => write!(f, "command not found: {name}"),
            Self::UnknownProcess(pid) => write!(f, "unknown process: {pid}"),
            Self::GroupClosed(group) => write!(f, "process group is closing: {group}"),
            Self::InvalidParent(pid) => write!(f, "invalid process parent: {pid}"),
            Self::InvalidSignal => f.write_str("invalid signal"),
            Self::Runtime(errno) => write!(f, "runtime process error: errno {errno}"),
            Self::StartFailed(errno, diagnostic) => write_start_failure(f, *errno, diagnostic),
            Self::ProcessLimit => f.write_str("unreaped process limit exceeded"),
        }
    }
}
impl std::error::Error for ProcessError {}
fn write_start_failure(
    f: &mut std::fmt::Formatter<'_>,
    errno: i32,
    diagnostic: &str,
) -> std::fmt::Result {
    write_start_errno(f, errno)?;
    if !diagnostic.is_empty() {
        write!(f, ": {diagnostic}")?;
    }
    Ok(())
}
fn write_start_errno(f: &mut std::fmt::Formatter<'_>, errno: i32) -> std::fmt::Result {
    match usize::try_from(errno)
        .ok()
        .and_then(|index| WASI_ERRNO_MESSAGES.get(index))
    {
        Some(message) => f.write_str(message),
        None => write!(f, "Unknown error {errno}"),
    }
}

// WASI errno numbers differ from the native host's numbers. Keep guest diagnostics
// identical in native boundary tests and the browser shell.
const WASI_ERRNO_MESSAGES: [&str; 77] = [
    "Success",
    "Argument list too long",
    "Permission denied",
    "Address already in use",
    "Cannot assign requested address",
    "Address family not supported by protocol",
    "Resource temporarily unavailable",
    "Operation already in progress",
    "Bad file descriptor",
    "Bad message",
    "Device or resource busy",
    "Operation canceled",
    "No child processes",
    "Software caused connection abort",
    "Connection refused",
    "Connection reset by peer",
    "Resource deadlock avoided",
    "Destination address required",
    "Numerical argument out of domain",
    "Disk quota exceeded",
    "File exists",
    "Bad address",
    "File too large",
    "No route to host",
    "Identifier removed",
    "Invalid or incomplete multibyte or wide character",
    "Operation now in progress",
    "Interrupted system call",
    "Invalid argument",
    "Input/output error",
    "Transport endpoint is already connected",
    "Is a directory",
    "Too many levels of symbolic links",
    "Too many open files",
    "Too many links",
    "Message too long",
    "Multihop attempted",
    "File name too long",
    "Network is down",
    "Network dropped connection on reset",
    "Network is unreachable",
    "Too many open files in system",
    "No buffer space available",
    "No such device",
    "No such file or directory",
    "Exec format error",
    "No locks available",
    "Link has been severed",
    "Cannot allocate memory",
    "No message of desired type",
    "Protocol not available",
    "No space left on device",
    "Function not implemented",
    "Transport endpoint is not connected",
    "Not a directory",
    "Directory not empty",
    "State not recoverable",
    "Socket operation on non-socket",
    "Operation not supported",
    "Inappropriate ioctl for device",
    "No such device or address",
    "Value too large for defined data type",
    "Owner died",
    "Operation not permitted",
    "Broken pipe",
    "Protocol error",
    "Protocol not supported",
    "Protocol wrong type for socket",
    "Numerical result out of range",
    "Read-only file system",
    "Illegal seek",
    "No such process",
    "Stale file handle",
    "Connection timed out",
    "Text file busy",
    "Invalid cross-device link",
    "Capabilities insufficient",
];
/// All entry points are nonblocking. Waiting must register wake notifications, not
/// poll or sleep. Kill targets one PID; group cleanup owns inherited descendants.
/// Completion means the host observed actual exits and released process-owned
/// descriptors. EPIPE is an I/O error,
/// NOT a reason for the host to overwrite a guest's chosen exit status with 141.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChildExit {
    Exited(i32),
    Signaled(i32),
}
impl ChildExit {
    pub fn status(self) -> i32 {
        match self {
            Self::Exited(code) => code,
            Self::Signaled(signal) => 128 + signal,
        }
    }
}

pub type ChildWait = LocalBoxFuture<'static, Result<ChildExit, ProcessError>>;

/// Forward unchanged process waits in a host wrapper that customizes other operations.
#[macro_export]
macro_rules! forward_process_waits {
    ($inner:ident) => {
        fn wait_start(
            &self,
            pid: $crate::process::ProcessId,
        ) -> futures::future::LocalBoxFuture<'static, Result<(), $crate::process::ProcessError>> {
            self.$inner.wait_start(pid)
        }
        fn wait(&self, pid: $crate::process::ProcessId) -> $crate::process::ChildWait {
            self.$inner.wait(pid)
        }
        fn kill(
            &self,
            pid: $crate::process::ProcessId,
            signal: i32,
        ) -> Result<(), $crate::process::ProcessError> {
            self.$inner.kill(pid, signal)
        }
        fn wait_direct_group(
            &self,
            group: $crate::process::GroupId,
        ) -> futures::future::LocalBoxFuture<'static, Result<(), $crate::process::ProcessError>> {
            self.$inner.wait_direct_group(group)
        }
    };
}
pub use forward_process_waits;

/// Forward unchanged process-group operations in a host wrapper that customizes other operations.
#[macro_export]
macro_rules! forward_process_groups {
    ($inner:ident) => {
        fn detach_group(
            &self,
            group: $crate::process::GroupId,
        ) -> $crate::executor::JoinHandle<Result<(), $crate::process::ProcessError>> {
            self.$inner.detach_group(group)
        }
        fn kill_group(
            &self,
            group: $crate::process::GroupId,
            signal: i32,
        ) -> Result<(), $crate::process::ProcessError> {
            self.$inner.kill_group(group, signal)
        }
        fn wait_group(
            &self,
            group: $crate::process::GroupId,
        ) -> futures::future::LocalBoxFuture<'static, Result<(), $crate::process::ProcessError>> {
            self.$inner.wait_group(group)
        }
        fn abandon_group(&self, group: $crate::process::GroupId, signal: i32) {
            self.$inner.abandon_group(group, signal)
        }
    };
}
pub use forward_process_groups;

/// Group drains shared by every observer of a group. The registry keeps only
/// weak handles: it must never own a drain that captures its host. Detach and
/// abandon keep their own strong handles.
#[derive(Default)]
pub(crate) struct GroupWaits(RefCell<BTreeMap<GroupId, WeakShared<WaitFuture>>>);

impl GroupWaits {
    /// Joins the live drain of `group`, or registers and joins the drain
    /// `start` builds. That drain must call [`Self::finish`] when it completes.
    pub(crate) fn observe(&self, group: GroupId, start: impl FnOnce() -> WaitFuture) -> WaitFuture {
        // Prune dropped observations so dead weak entries cannot accumulate.
        self.0
            .borrow_mut()
            .retain(|_, wait| wait.upgrade().is_some());
        let live = self.0.borrow().get(&group).and_then(WeakShared::upgrade);
        if let Some(wait) = live {
            return wait.boxed_local();
        }
        let wait = start().shared();
        self.0
            .borrow_mut()
            .insert(group, wait.downgrade().expect("new drain is unpolled"));
        wait.boxed_local()
    }
    /// No observer still holds a drain.
    pub(crate) fn unobserved(&self) -> bool {
        self.0
            .borrow()
            .values()
            .all(|wait| wait.upgrade().is_none())
    }
    /// Forgets the completed drain of `group`.
    pub(crate) fn finish(&self, group: GroupId) {
        self.0.borrow_mut().remove(&group);
    }
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.0.borrow().len()
    }
    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.0.borrow().is_empty()
    }
}

/// Detaches a group drain. An already-empty group is reaped synchronously; a
/// pending drain stays shared and is driven by a task on the host executor.
pub(crate) fn detach_group_wait(
    executor: &Executor,
    wait_group: impl Fn() -> WaitFuture,
) -> JoinHandle<Result<(), ProcessError>> {
    match wait_group().now_or_never() {
        Some(result) => JoinHandle::ready(result),
        None => executor.spawn(wait_group()),
    }
}

/// Joins child waits for group cleanup. A typed startup failure is a consumed
/// terminal child result, not a failure to observe or reap that child: `wait`
/// reports it to the command, and group waits own only lifecycle cleanup.
pub(crate) async fn join_child_waits(waits: Vec<ChildWait>) -> Result<(), ProcessError> {
    for result in futures::future::join_all(waits).await {
        if let Err(error) = result
            && !matches!(error, ProcessError::StartFailed(..))
        {
            return Err(error);
        }
    }
    Ok(())
}

/// The group-wait half of a host's `ProcessHost` impl. The host provides
/// `executor` and `waits: GroupWaits` fields plus inherent `direct_waits` and
/// `group_drain`; the drain must call `GroupWaits::finish` when it completes.
macro_rules! share_group_waits {
    () => {
        fn wait_direct_group(&self, group: GroupId) -> WaitFuture {
            Box::pin(join_child_waits(self.direct_waits(group)))
        }
        fn detach_group(&self, group: GroupId) -> JoinHandle<Result<(), ProcessError>> {
            detach_group_wait(&self.0.executor, || self.wait_group(group))
        }
        fn wait_group(&self, group: GroupId) -> WaitFuture {
            self.0.waits.observe(group, || self.group_drain(group))
        }
    };
}
pub(crate) use share_group_waits;

pub trait ProcessHost {
    /// The embedding's shell process, distinct from synthetic async job handles.
    fn shell_pid(&self) -> Option<ProcessId> {
        None
    }
    /// Publish a real signal to this shell process, preserving the host outcome tag.
    fn signal_self(&self, _signal: i32) -> Result<(), ProcessError> {
        Err(ProcessError::Runtime(58))
    }
    /// Allocate a group ID synchronously, without running command work. IDs are
    /// unique for the lifetime of this host, including through shared handles and
    /// after groups are reaped. Independent clients sharing a host must use this
    /// allocator. Explicit numeric IDs remain supported, but their caller owns
    /// avoiding aliases with other clients, including allocated IDs.
    fn allocate_group(&self) -> GroupId;
    fn allocate_background_group(&self) -> GroupId {
        self.allocate_group()
    }
    /// Nonblocking signal checkpoint. Only foreground cancellation consumes it.
    fn interrupted(&self) -> bool {
        false
    }
    /// Nonconsuming stop checkpoint for work no foreground probe covers, such as
    /// background jobs. A WASI host unwinds the guest here once it is stopped.
    fn check_stop(&self) {}
    /// Check whether `path` is executable from `cwd` without spawning it. The
    /// returned future owns any host request and cancellation must retire it.
    fn access(
        &self,
        path: String,
        cwd: String,
    ) -> LocalBoxFuture<'static, Result<(), ProcessError>>;
    fn spawn(&self, request: SpawnRequest) -> Result<ProcessId, ProcessError>;
    /// Success leaves this image without returning to the interpreter.
    fn exec(&self, _request: &ExecRequest) -> Result<std::convert::Infallible, ProcessError> {
        Err(ProcessError::Runtime(58))
    }
    /// Automatic replacement cannot leave shell-owned work behind.
    fn exec_ready(&self) -> bool {
        true
    }
    /// Observe executable startup without collecting the child or awaiting teardown.
    /// StartFailed carries the admitted child's startup errno; Runtime(11) means cancellation
    /// prevented entry and the terminal wait still owns its actual outcome.
    fn wait_start(&self, pid: ProcessId) -> LocalBoxFuture<'static, Result<(), ProcessError>>;
    fn wait(&self, pid: ProcessId) -> ChildWait;
    fn signal_child(&self, pid: ProcessId, signal: i32) -> Result<(), ProcessError> {
        self.kill(pid, signal)
    }
    fn kill(&self, pid: ProcessId, signal: i32) -> Result<(), ProcessError>;
    /// Wait only for shell-owned direct processes, never inherited descendants.
    /// The caller must first join its shell execution tasks so admission is done.
    fn wait_direct_group(
        &self,
        group: GroupId,
    ) -> LocalBoxFuture<'static, Result<(), ProcessError>>;
    /// Start host-owned natural reaping without signaling residual descendants.
    /// The returned join observes cleanup; dropping it must not stop the reaper.
    fn detach_group(&self, group: GroupId) -> JoinHandle<Result<(), ProcessError>>;
    fn kill_group(&self, group: GroupId, signal: i32) -> Result<(), ProcessError>;
    /// Wait for and reap every process in the group, including descendants
    /// spawned while waiting. Use `wait` for an individual process's exit code.
    fn wait_group(&self, group: GroupId) -> LocalBoxFuture<'static, Result<(), ProcessError>>;
    /// Transfer cleanup ownership to the host when a caller drops its future.
    /// The host must arrange kill AND confirmed reaping without that future.
    fn abandon_group(&self, group: GroupId, signal: i32);
    /// Collect producers with no logical reader or process owner. Call again
    /// after session descriptors close; live peer readers remain independent.
    /// Hosts without detached I/O have no additional work.
    fn shutdown_io(&self) -> LocalBoxFuture<'static, ()> {
        Box::pin(futures::future::ready(()))
    }
}

struct Child {
    group: GroupId,
    parent: Option<ProcessId>,
    direct: bool,
    cancel: Cancel,
    signal: Rc<Cell<i32>>,
    exit: JoinHandle<ChildExit>,
}
type Program = dyn Fn(SpawnRequest, Cancel) -> LocalBoxFuture<'static, i32>;
struct HostState {
    executor: Executor,
    registry: RefCell<BTreeMap<String, Rc<Program>>>,
    accesses: RefCell<BTreeMap<String, Result<(), i32>>>,
    traversal: RefCell<BTreeMap<String, i32>>,
    directories: RefCell<BTreeSet<String>>,
    children: RefCell<BTreeMap<ProcessId, Child>>,
    // Only unreaped groups have entries; true means reject new descendants.
    groups: RefCell<BTreeMap<GroupId, bool>>,
    waits: GroupWaits,
    next: Cell<ProcessId>,
    next_group: Cell<GroupId>,
}
#[derive(Clone)]
pub struct InProcessHost(Rc<HostState>);
impl InProcessHost {
    pub fn new(executor: Executor) -> Self {
        Self(Rc::new(HostState {
            executor,
            registry: RefCell::new(BTreeMap::new()),
            accesses: RefCell::new(BTreeMap::new()),
            traversal: RefCell::new(BTreeMap::new()),
            directories: RefCell::new(BTreeSet::new()),
            children: RefCell::new(BTreeMap::new()),
            groups: RefCell::new(BTreeMap::new()),
            waits: GroupWaits::default(),
            next: Cell::new(1),
            next_group: Cell::new(1),
        }))
    }
    /// Register one exact canonical executable path, never a basename alias.
    /// Callbacks construct futures; command work belongs inside the future.
    pub fn register(
        &self,
        name: impl Into<String>,
        program: impl Fn(SpawnRequest, Cancel) -> LocalBoxFuture<'static, i32> + 'static,
    ) {
        let name = name.into();
        self.register_ancestors(&name);
        self.0
            .traversal
            .borrow_mut()
            .entry(name.clone())
            .or_insert(54);
        self.0.registry.borrow_mut().insert(name, Rc::new(program));
    }
    /// Install deterministic executable-access results for native/WASI shell
    /// fixtures. This is explicit host capability data, not a spawn probe.
    pub fn register_access(
        &self,
        path: impl Into<String>,
        cwd: impl Into<String>,
        result: Result<(), i32>,
    ) {
        let path = path.into();
        let cwd = cwd.into();
        let key = access_path(&cwd, &path, None).expect("unchecked fixture path");
        self.register_ancestors(&key);
        self.0.accesses.borrow_mut().insert(key, result);
    }
    /// Mark a fixture node as non-traversable (e.g. a file or denied
    /// directory). Unlike its final-component X_OK result, this error applies
    /// before subsequent components, including `.` and `..`, are resolved.
    pub fn register_traversal_error(
        &self,
        path: impl Into<String>,
        cwd: impl Into<String>,
        errno: i32,
    ) {
        let key = access_path(&cwd.into(), &path.into(), None).expect("unchecked fixture path");
        self.register_ancestors(&key);
        self.0.traversal.borrow_mut().insert(key, errno);
    }
    /// Declare an existing, traversable fixture directory, including empty ones.
    pub fn register_directory(&self, path: impl Into<String>, cwd: impl Into<String>) {
        let key = access_path(&cwd.into(), &path.into(), None).expect("unchecked fixture path");
        self.register_ancestors(&key);
        self.0.directories.borrow_mut().insert(key);
    }
    fn register_ancestors(&self, path: &str) {
        let mut directories = self.0.directories.borrow_mut();
        for (index, _) in path.match_indices('/') {
            directories.insert(path[..index.max(1)].to_owned());
        }
    }
    pub fn active_count(&self) -> usize {
        self.0
            .children
            .borrow()
            .values()
            .filter(|child| !child.exit.is_finished())
            .count()
    }
    pub fn retained_count(&self) -> usize {
        self.0.children.borrow().len()
    }
    /// The exit handles of every child still recorded in `group`.
    fn group_exits(&self, group: GroupId) -> Vec<(ProcessId, JoinHandle<ChildExit>)> {
        self.0
            .children
            .borrow()
            .iter()
            .filter(|(_, child)| child.group == group)
            .map(|(&pid, child)| (pid, child.exit.clone()))
            .collect()
    }
    /// Waits for the shell-owned direct children of `group`.
    fn direct_waits(&self, group: GroupId) -> Vec<ChildWait> {
        self.0
            .children
            .borrow()
            .iter()
            .filter(|(_, child)| child.group == group && child.direct)
            .map(|(&pid, _)| self.wait(pid))
            .collect()
    }
    /// The one drain of `group`. It captures the current exits eagerly so
    /// another waiter may reap records without stealing these joins; later
    /// waves include descendants spawned while waiting.
    fn group_drain(&self, group: GroupId) -> WaitFuture {
        let mut batch = self.group_exits(group);
        let host = self.clone();
        async move {
            loop {
                for (pid, exit) in batch {
                    exit.await;
                    host.reap(pid);
                }
                batch = host.group_exits(group);
                if batch.is_empty() {
                    break;
                }
            }
            host.0.waits.finish(group);
            Ok(())
        }
        .boxed_local()
    }
    fn reap(&self, pid: ProcessId) {
        let mut children = self.0.children.borrow_mut();
        if let Some(removed) = children.remove(&pid) {
            // Preserve subtree ancestry when an intermediate process has already
            // exited and been waited before its descendants finish.
            for child in children
                .values_mut()
                .filter(|child| child.parent == Some(pid))
            {
                child.parent = removed.parent;
            }
            if !children.values().any(|child| child.group == removed.group) {
                self.0.groups.borrow_mut().remove(&removed.group);
            }
        }
    }
    fn signal_valid(signal: i32) -> Result<(), ProcessError> {
        if (1..=127).contains(&signal) {
            Ok(())
        } else {
            Err(ProcessError::InvalidSignal)
        }
    }
    fn cancel(child: &Child, signal: i32) {
        if !child.cancel.is_cancelled() {
            child.signal.set(signal);
            child.cancel.cancel();
        }
    }
}
impl ProcessHost for InProcessHost {
    fn access(
        &self,
        path: String,
        cwd: String,
    ) -> LocalBoxFuture<'static, Result<(), ProcessError>> {
        let result = access_path(
            &cwd,
            &path,
            Some((&self.0.traversal.borrow(), &self.0.directories.borrow())),
        )
        .and_then(|key| {
            self.0
                .accesses
                .borrow()
                .get(&key)
                .copied()
                .or_else(|| {
                    self.0
                        .registry
                        .borrow()
                        .contains_key(&key)
                        .then_some(Ok(()))
                })
                .unwrap_or(Err(44))
        });
        Box::pin(futures::future::ready(
            result.map_err(ProcessError::Runtime),
        ))
    }
    fn allocate_group(&self) -> GroupId {
        let group = self.0.next_group.get();
        self.0
            .next_group
            .set(group.checked_add(1).expect("process group id exhausted"));
        group
    }
    fn spawn(&self, request: SpawnRequest) -> Result<ProcessId, ProcessError> {
        if self.retained_count() >= 4096 {
            return Err(ProcessError::ProcessLimit);
        }
        let name = request.executable.clone();
        let key = access_path(
            &request.cwd,
            &name,
            Some((&self.0.traversal.borrow(), &self.0.directories.borrow())),
        )
        .map_err(ProcessError::Runtime)?;
        if let Some(Err(errno)) = self.0.accesses.borrow().get(&key) {
            return Err(ProcessError::Runtime(*errno));
        }
        let program = self
            .0
            .registry
            .borrow()
            .get(&key)
            .cloned()
            .ok_or(ProcessError::UnknownCommand(name))?;
        let group = request.group;
        let parent = request.parent;
        if self.0.groups.borrow().get(&group) == Some(&true) {
            return Err(ProcessError::GroupClosed(group));
        }
        if let Some(parent) = parent {
            let children = self.0.children.borrow();
            if !children.get(&parent).is_some_and(|child| {
                child.group == group && !child.exit.is_finished() && !child.cancel.is_cancelled()
            }) {
                return Err(ProcessError::InvalidParent(parent));
            }
        }
        let pid = self.0.next.get();
        self.0
            .next
            .set(pid.checked_add(1).expect("process id exhausted"));
        let cancel = Cancel::new();
        let child_cancel = cancel.clone();
        let signal = Rc::new(Cell::new(15));
        let child_signal = signal.clone();
        // Construct inside the task: a cancelled, never-polled child must not run
        // registry code, and its inherited endpoints must still be dropped.
        let exit = self.0.executor.spawn(async move {
            if child_cancel.is_cancelled() {
                return ChildExit::Signaled(child_signal.get());
            }
            let future = program(request, child_cancel.clone());
            match child_cancel.run(future).await {
                Ok(status) => ChildExit::Exited(status),
                Err(_) => ChildExit::Signaled(child_signal.get()),
            }
        });
        self.0.groups.borrow_mut().entry(group).or_insert(false);
        self.0.children.borrow_mut().insert(
            pid,
            Child {
                group,
                parent,
                direct: parent.is_none(),
                cancel,
                signal,
                exit,
            },
        );
        Ok(pid)
    }
    fn wait_start(&self, pid: ProcessId) -> LocalBoxFuture<'static, Result<(), ProcessError>> {
        // Registry lookup/admission is all the fallible setup in this host.
        let result = self
            .0
            .children
            .borrow()
            .contains_key(&pid)
            .then_some(())
            .ok_or(ProcessError::UnknownProcess(pid));
        futures::future::ready(result).boxed_local()
    }
    fn wait(&self, pid: ProcessId) -> ChildWait {
        let exit = self
            .0
            .children
            .borrow()
            .get(&pid)
            .map(|child| child.exit.clone());
        let host = self.clone();
        Box::pin(async move {
            let status = exit.ok_or(ProcessError::UnknownProcess(pid))?.await;
            host.reap(pid);
            Ok(status)
        })
    }
    fn kill(&self, pid: ProcessId, signal: i32) -> Result<(), ProcessError> {
        Self::signal_valid(signal)?;
        let children = self.0.children.borrow();
        let child = children
            .get(&pid)
            .ok_or(ProcessError::UnknownProcess(pid))?;
        // Match runtime_proc.kill: a reader-local abort signals only this PID.
        // Inherited descendants remain owned by the enclosing job's cleanup.
        Self::cancel(child, signal);
        Ok(())
    }
    fn kill_group(&self, group: GroupId, signal: i32) -> Result<(), ProcessError> {
        Self::signal_valid(signal)?;
        if let Some(closed) = self.0.groups.borrow_mut().get_mut(&group) {
            *closed = true;
        }
        for child in self
            .0
            .children
            .borrow()
            .values()
            .filter(|child| child.group == group)
        {
            Self::cancel(child, signal);
        }
        Ok(())
    }
    share_group_waits!();
    fn abandon_group(&self, group: GroupId, signal: i32) {
        if self.kill_group(group, signal).is_ok() {
            let wait = self.wait_group(group);
            self.0.executor.spawn(async move {
                let _ = wait.await;
            });
        }
    }
}

/// An owned job lifetime. Await terminate on interrupts/shutdown; Drop transfers
/// unfinished cleanup to the process host, which must outlive the executor drain.
pub struct ProcessGroup {
    host: Rc<dyn ProcessHost>,
    id: GroupId,
    terminated: bool,
    signal: Option<Rc<Cell<Option<i32>>>>,
    abandon_signal: i32,
}
impl ProcessGroup {
    pub fn new(host: Rc<dyn ProcessHost>, id: GroupId) -> Self {
        Self {
            host,
            id,
            terminated: false,
            signal: None,
            abandon_signal: 15,
        }
    }
    pub fn with_signal(mut self, signal: Rc<Cell<Option<i32>>>) -> Self {
        self.signal = Some(signal);
        self
    }
    /// Complete shell-owned work, transferring residual descendants to the host.
    /// Direct waits and shell task joins determine the shell's status, not this
    /// separately owned reaper. Cancellation before transfer still abandons all.
    pub async fn complete(&mut self) -> Result<JoinHandle<Result<(), ProcessError>>, ProcessError> {
        self.host.wait_direct_group(self.id).await?;
        let cleanup = self.host.detach_group(self.id);
        self.terminated = true;
        Ok(cleanup)
    }
    /// Confirm every descendant exit and release cleanup ownership without a signal.
    /// If this future is dropped before completion, Drop still abandons the group.
    pub async fn finish(&mut self) -> Result<(), ProcessError> {
        self.host.wait_group(self.id).await?;
        self.terminated = true;
        Ok(())
    }
    pub async fn terminate(&mut self, signal: i32) -> Result<(), ProcessError> {
        if !(1..=64).contains(&signal) {
            return Err(ProcessError::InvalidSignal);
        }
        self.abandon_signal = signal;
        if let Some(reason) = &self.signal {
            reason.set(Some(signal));
        }
        self.host.kill_group(self.id, signal)?;
        self.finish().await
    }
}
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if !self.terminated {
            self.host.abandon_group(
                self.id,
                self.signal
                    .as_ref()
                    .and_then(|signal| signal.get())
                    .unwrap_or(self.abandon_signal),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::io::{IoError, pipe};
    use futures::FutureExt;
    fn request(name: &str, group: GroupId) -> SpawnRequest {
        SpawnRequest {
            executable: format!("/home/guest/{name}"),
            argv: vec![name.into()],
            env: BTreeMap::new(),
            cwd: "/".into(),
            fds: FdTable::default(),
            group,
            parent: None,
        }
    }
    #[test]
    fn executable_registration_admits_only_the_exact_canonical_path_and_never_runs_queries() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        let calls = Rc::new(Cell::new(0));
        let observed = calls.clone();
        host.register("/one/tool", move |_, _| {
            observed.set(observed.get() + 1);
            Box::pin(async { 0 })
        });
        assert_eq!(
            host.access("tool".into(), "/one".into()).now_or_never(),
            Some(Ok(()))
        );
        assert_eq!(
            host.access("./tool".into(), "/one".into()).now_or_never(),
            Some(Ok(()))
        );
        for path in ["/other/tool", "/usr/bin/tool", "/tool"] {
            assert_eq!(
                host.access(path.into(), "/one".into()).now_or_never(),
                Some(Err(ProcessError::Runtime(44)))
            );
            let mut req = request("unused", 1);
            req.executable = path.into();
            req.argv = vec![path.into()];
            assert!(matches!(
                host.spawn(req),
                Err(ProcessError::UnknownCommand(_) | ProcessError::Runtime(44))
            ));
        }
        assert_eq!(calls.get(), 0);
        assert_eq!(host.retained_count(), 0);
        host.register_access("/one/tool", "/", Err(2));
        let mut req = request("unused", 1);
        req.executable = "/one/tool".into();
        req.argv = vec!["/one/tool".into()];
        assert_eq!(host.spawn(req), Err(ProcessError::Runtime(2)));
        assert_eq!(calls.get(), 0);
    }
    #[test]
    fn access_and_spawn_walk_ancestors_before_resolving_dot_components() {
        let host = InProcessHost::new(Executor::new());
        host.register("/one/tool", |_, _| Box::pin(async { 7 }));
        host.register_traversal_error("/file", "/", 54);
        host.register_traversal_error("/denied", "/", 44);
        for (path, errno) in [
            ("/file/../one/tool", 54),
            ("/file/./../one/tool", 54),
            ("/denied/../one/tool", 44),
            ("/denied/./../one/tool", 44),
            ("/missing/../one/tool", 44),
            ("/missing/./../one/tool", 44),
            ("/one/tool/../tool", 54),
            ("/one/tool/", 54),
        ] {
            assert_eq!(
                host.access(path.into(), "/".into()).now_or_never(),
                Some(Err(ProcessError::Runtime(errno)))
            );
            let mut req = request("unused", 1);
            req.executable = path.into();
            req.argv = vec![path.into()];
            assert_eq!(host.spawn(req), Err(ProcessError::Runtime(errno)));
        }
        assert_eq!(
            host.access("/one/../one/tool".into(), "/".into())
                .now_or_never(),
            Some(Ok(()))
        );
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn group_allocator_is_shared_and_never_reuses_reaped_ids() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        let other = host.clone();
        host.register("/home/guest/exit", |_, _| Box::pin(async { 0 }));
        let first = host.allocate_group();
        let second = other.allocate_group();
        assert_ne!(first, second);
        host.spawn(request("exit", first)).unwrap();
        other.spawn(request("exit", second)).unwrap();
        ex.drive(10);
        assert_eq!(host.wait_group(first).now_or_never(), Some(Ok(())));
        assert_eq!(other.wait_group(second).now_or_never(), Some(Ok(())));
        assert!(host.0.groups.borrow().is_empty());
        let third = other.allocate_group();
        let fourth = host.allocate_group();
        let mut ids = vec![first, second, third, fourth];
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), 4);
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn explicit_numeric_groups_do_not_require_allocation() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/exit", |_, _| Box::pin(async { 17 }));
        // Explicit IDs are a caller-managed namespace, not allocator reservations.
        for group in [0, 123, GroupId::MAX] {
            let pid = host.spawn(request("exit", group)).unwrap();
            ex.drive(10);
            assert_eq!(
                host.wait(pid).now_or_never(),
                Some(Ok(ChildExit::Exited(17)))
            );
        }
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn finish_confirms_natural_exit_without_cancelling() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/exit", |_, _| Box::pin(async { 17 }));
        let group = host.allocate_group();
        let pid = host.spawn(request("exit", group)).unwrap();
        let wait = host.wait(pid);
        let mut guard = ProcessGroup::new(Rc::new(host.clone()), group);
        assert_eq!(guard.finish().now_or_never(), None);
        assert!(!guard.terminated);
        ex.drive(10);
        assert_eq!(guard.finish().now_or_never(), Some(Ok(())));
        assert_eq!(wait.now_or_never(), Some(Ok(ChildExit::Exited(17))));
        assert!(guard.terminated);
        drop(guard);
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn empty_detach_completes_without_scheduling_a_task() {
        let executor = Executor::new();
        let host = InProcessHost::new(executor.clone());
        for _ in 0..256 {
            let group = host.allocate_group();
            let cleanup = host.detach_group(group);
            assert!(cleanup.is_finished());
            assert_eq!(cleanup.now_or_never(), Some(Ok(())));
        }
        let drive = executor.drive(1024);
        assert_eq!(drive.polls, 0);
        assert_eq!(drive.pending, 0);
        assert!(host.0.groups.borrow().is_empty());
        assert!(host.0.waits.is_empty());
    }
    #[test]
    fn group_waits_share_one_drain_until_finished() {
        let waits = Rc::new(GroupWaits::default());
        let (release, gate) = futures::channel::oneshot::channel::<()>();
        let starts = Rc::new(Cell::new(0));
        let start = |waits: &Rc<GroupWaits>, gate| {
            let waits = waits.clone();
            starts.set(starts.get() + 1);
            async move {
                let _ = gate.await;
                waits.finish(7);
                Ok(())
            }
            .boxed_local()
        };
        let mut first = waits.observe(7, || start(&waits, gate));
        let mut second = waits.observe(7, || unreachable!("a live drain is shared"));
        assert_eq!((starts.get(), waits.len()), (1, 1));
        assert!(!waits.unobserved());
        assert_eq!(first.as_mut().now_or_never(), None);
        release.send(()).unwrap();
        assert_eq!(second.as_mut().now_or_never(), Some(Ok(())));
        assert_eq!(first.now_or_never(), Some(Ok(())));
        assert!(waits.is_empty() && waits.unobserved());
        drop(second);
        // A dropped unfinished observation is pruned by the next observe.
        let (_release, gate) = futures::channel::oneshot::channel::<()>();
        drop(waits.observe(8, || start(&waits, gate)));
        assert!(waits.unobserved());
        let (_release, gate) = futures::channel::oneshot::channel::<()>();
        let _live = waits.observe(9, || start(&waits, gate));
        assert_eq!((starts.get(), waits.len()), (3, 1));
    }
    #[test]
    fn dropping_wait_observers_does_not_retain_inprocess_host() {
        for polled in [false, true] {
            let ex = Executor::new();
            let host = InProcessHost::new(ex.clone());
            host.register("/home/guest/wait", |_, _| {
                Box::pin(futures::future::pending())
            });
            let group = host.allocate_group();
            host.spawn(request("wait", group)).unwrap();
            ex.drive(64);
            let references = Rc::strong_count(&host.0);
            let wait = host.wait_group(group);
            if polled {
                assert!(wait.now_or_never().is_none());
            } else {
                drop(wait);
            }
            assert_eq!(Rc::strong_count(&host.0), references, "polled={polled}");
            // Dropped observations must not prevent a new drain from taking over.
            host.kill_group(group, 15).unwrap();
            ex.drive(64);
            assert_eq!(host.wait_group(group).now_or_never(), Some(Ok(())));
            assert_eq!(host.retained_count(), 0);
            assert!(host.0.waits.is_empty());
            for unobserved in 100..116 {
                drop(host.wait_group(unobserved));
                assert_eq!(host.0.waits.len(), 1);
            }
            let weak = Rc::downgrade(&host.0);
            drop(host);
            assert!(weak.upgrade().is_none());
            assert_eq!(ex.drive(64).pending, 0);
        }
    }
    #[test]
    fn dropping_detached_wait_observer_preserves_inprocess_reaper() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        let release = Cancel::new();
        let gate = release.clone();
        host.register("/home/guest/wait", move |_, _| {
            let gate = gate.clone();
            async move {
                gate.cancelled().await;
                17
            }
            .boxed_local()
        });
        let group = host.allocate_group();
        host.spawn(request("wait", group)).unwrap();
        ex.drive(64);
        drop(host.detach_group(group));
        release.cancel();
        ex.drive(256);
        assert_eq!(host.retained_count(), 0);
        assert!(host.0.groups.borrow().is_empty());
        assert!(host.0.waits.is_empty());
        let weak = Rc::downgrade(&host.0);
        drop(host);
        assert!(weak.upgrade().is_none());
        assert_eq!(ex.drive(64).pending, 0);
    }
    #[test]
    fn dropped_pending_finish_preserves_abandon_cleanup() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/wait", |_, _| {
            Box::pin(futures::future::pending())
        });
        let group = host.allocate_group();
        let pid = host.spawn(request("wait", group)).unwrap();
        let wait = host.wait(pid);
        let mut guard = ProcessGroup::new(Rc::new(host.clone()), group);
        assert_eq!(guard.finish().now_or_never(), None);
        drop(guard);
        ex.drive(20);
        assert_eq!(wait.now_or_never(), Some(Ok(ChildExit::Signaled(15))));
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn group_wait_reaps_successive_descendant_waves() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        let weak_host = Rc::downgrade(&host.0);
        let remaining = Rc::new(Cell::new(8192));
        let count = remaining.clone();
        host.register("/home/guest/chain", move |request, _| {
            let host = InProcessHost(weak_host.upgrade().unwrap());
            let count = count.clone();
            Box::pin(async move {
                if count.get() > 0 {
                    count.set(count.get() - 1);
                    host.spawn(request).unwrap();
                }
                0
            })
        });
        let group = host.allocate_group();
        host.spawn(request("chain", group)).unwrap();
        let wait = host.wait_group(group);
        let joined = ex.spawn(wait);
        ex.drive(100_000);
        assert_eq!(joined.now_or_never(), Some(Ok(())));
        assert_eq!(remaining.get(), 0);
        assert_eq!(host.retained_count(), 0);
        assert!(host.0.groups.borrow().is_empty());
    }
    #[test]
    fn exits_notify_joiners_and_reap_fds() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/write", |request, cancel| {
            Box::pin(async move {
                request
                    .fds
                    .get(13)
                    .unwrap()
                    .write_all(b"ok", &cancel)
                    .await
                    .unwrap();
                7
            })
        });
        let (read, write) = pipe();
        let mut req = request("write", 1);
        req.fds.insert(13, write);
        let pid = host.spawn(req).unwrap();
        let wait = host.wait(pid);
        let other = host.wait(pid);
        ex.drive(10);
        assert_eq!(host.active_count(), 0);
        assert_eq!(wait.now_or_never(), Some(Ok(ChildExit::Exited(7))));
        assert_eq!(other.now_or_never(), Some(Ok(ChildExit::Exited(7))));
        let mut bytes = [0; 8];
        assert_eq!(read.read(&mut bytes).now_or_never(), Some(Ok(2)));
        assert_eq!(&bytes[..2], b"ok");
        assert_eq!(read.read(&mut bytes).now_or_never(), Some(Ok(0)));
        assert_eq!(host.retained_count(), 0);
        assert!(host.0.groups.borrow().is_empty());
    }
    #[test]
    fn handled_broken_pipe_status_is_not_overwritten() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/handle", |req, _| {
            Box::pin(async move {
                assert_eq!(
                    req.fds.get(1).unwrap().write(b"x").await,
                    Err(IoError::BrokenPipe)
                );
                23
            })
        });
        let (read, write) = pipe();
        drop(read);
        let mut req = request("handle", 1);
        req.fds.insert(1, write);
        let pid = host.spawn(req).unwrap();
        ex.drive(10);
        assert_eq!(
            host.wait(pid).now_or_never(),
            Some(Ok(ChildExit::Exited(23)))
        );
    }
    #[test]
    fn pid_kill_leaves_descendants_for_group_cleanup_without_background() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/wait", |_, _| {
            Box::pin(futures::future::pending())
        });
        let root = host.spawn(request("wait", 1)).unwrap();
        let mut req = request("wait", 1);
        req.parent = Some(root);
        let child = host.spawn(req).unwrap();
        let mut req = request("wait", 1);
        req.parent = Some(child);
        let grandchild = host.spawn(req).unwrap();
        let background = host.spawn(request("wait", 2)).unwrap();
        let root_wait = host.wait(root);
        let child_wait = host.wait(child);
        let grandchild_wait = host.wait(grandchild);
        ex.drive(10);
        host.kill(root, 2).unwrap();
        ex.drive(10);
        assert_eq!(host.active_count(), 3);
        assert!(host.wait(child).now_or_never().is_none());
        assert!(host.wait(grandchild).now_or_never().is_none());
        host.kill_group(1, 2).unwrap();
        ex.drive(10);
        assert_eq!(host.active_count(), 1);
        assert_eq!(host.wait_group(1).now_or_never(), Some(Ok(())));
        assert_eq!(root_wait.now_or_never(), Some(Ok(ChildExit::Signaled(2))));
        assert_eq!(child_wait.now_or_never(), Some(Ok(ChildExit::Signaled(2))));
        assert_eq!(
            grandchild_wait.now_or_never(),
            Some(Ok(ChildExit::Signaled(2)))
        );
        assert_eq!(host.retained_count(), 1);
        host.kill_group(2, 15).unwrap();
        assert!(matches!(
            host.spawn(request("wait", 2)),
            Err(ProcessError::GroupClosed(2))
        ));
        let wait = host.wait(background);
        ex.drive(10);
        assert_eq!(wait.now_or_never(), Some(Ok(ChildExit::Signaled(15))));
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn cancellation_before_first_poll_drops_inherited_endpoints() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        let called = Rc::new(Cell::new(false));
        let invocation = called.clone();
        host.register("/home/guest/never", move |_, _| {
            invocation.set(true);
            Box::pin(async { 0 })
        });
        let (read, write) = pipe();
        let mut req = request("never", 1);
        req.fds.insert(77, write);
        host.spawn(req).unwrap();
        host.abandon_group(1, 2);
        ex.drive(10);
        assert!(!called.get());
        assert_eq!(host.retained_count(), 0);
        assert_eq!(read.read(&mut [0; 1]).now_or_never(), Some(Ok(0)));
    }
    #[test]
    fn pid_kill_leaves_orphan_after_intermediate_reaping_until_group_cleanup() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/wait", |_, _| {
            Box::pin(futures::future::pending())
        });
        let gate = crate::executor::Event::default();
        let event = gate.clone();
        host.register("/home/guest/exit", move |_, _| {
            let wait = event.listen();
            Box::pin(async move {
                wait.await;
                0
            })
        });
        let root = host.spawn(request("wait", 1)).unwrap();
        let mut req = request("exit", 1);
        req.parent = Some(root);
        let middle = host.spawn(req).unwrap();
        let mut req = request("wait", 1);
        req.parent = Some(middle);
        let leaf = host.spawn(req).unwrap();
        let root_wait = host.wait(root);
        let leaf_wait = host.wait(leaf);
        ex.drive(10);
        gate.notify();
        ex.drive(10);
        assert_eq!(
            host.wait(middle).now_or_never(),
            Some(Ok(ChildExit::Exited(0)))
        );
        host.kill(root, 2).unwrap();
        ex.drive(10);
        assert!(host.wait(leaf).now_or_never().is_none());
        assert_eq!(host.active_count(), 1);
        host.kill_group(1, 2).unwrap();
        ex.drive(10);
        assert_eq!(host.wait_group(1).now_or_never(), Some(Ok(())));
        assert_eq!(root_wait.now_or_never(), Some(Ok(ChildExit::Signaled(2))));
        assert_eq!(leaf_wait.now_or_never(), Some(Ok(ChildExit::Signaled(2))));
        assert_eq!(host.retained_count(), 0);
    }
    #[test]
    fn dropped_group_transfers_confirmed_cleanup_to_executor() {
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        host.register("/home/guest/wait", |_, _| {
            Box::pin(futures::future::pending())
        });
        host.spawn(request("wait", 1)).unwrap();
        ex.drive(10);
        {
            let _guard = ProcessGroup::new(Rc::new(host.clone()), 1);
        }
        ex.drive(20);
        assert_eq!(host.active_count(), 0);
        assert_eq!(host.retained_count(), 0);
        assert!(host.0.groups.borrow().is_empty());
    }
    #[test]
    fn inherited_inprocess_member_does_not_delay_shell_completion_or_wait() {
        use crate::{
            Limits, Session,
            io::{self, Endpoint, MemoryFs},
        };
        let ex = Executor::new();
        let host = InProcessHost::new(ex.clone());
        let release = Cancel::new();
        let gate = release.clone();
        host.register("/home/guest/linger", move |request, _| {
            let gate = gate.clone();
            async move {
                gate.cancelled().await;
                drop(request);
                23
            }
            .boxed_local()
        });
        let weak = Rc::downgrade(&host.0);
        host.register("/home/guest/parent", move |mut req, _| {
            let host = InProcessHost(weak.upgrade().unwrap());
            async move {
                let parent = host
                    .0
                    .children
                    .borrow()
                    .iter()
                    .find(|(_, child)| {
                        child.group == req.group && child.direct && !child.exit.is_finished()
                    })
                    .map(|(&pid, _)| pid)
                    .unwrap();
                req.parent = Some(parent);
                req.executable = "/home/guest/linger".into();
                req.argv = vec!["linger".into()];
                host.spawn(req).unwrap();
                7
            }
            .boxed_local()
        });
        let shell = Rc::new(Session::new(
            ex.clone(),
            Rc::new(host.clone()),
            Rc::new(MemoryFs::new(4096)),
            Limits::default(),
        ));
        let (output, captured) = io::capture(4096);
        let (reader, writer) = pipe();
        let mut fds = FdTable::default();
        fds.insert(0, Endpoint::null());
        fds.insert(1, output);
        fds.insert(3, writer);
        shell.set_descriptors(fds).unwrap();
        let command = shell.start("parent; echo READY").unwrap();
        ex.drive(256);
        assert!(
            command.is_finished(),
            "prompt must precede inherited member exit"
        );
        assert_eq!(command.now_or_never(), Some(0));
        assert_eq!(captured.bytes(), b"READY\n");
        assert_eq!(host.active_count(), 1);
        assert_eq!(host.retained_count(), 1);
        assert_eq!(shell.background_jobs(), 0);
        let group = *host.0.groups.borrow().keys().next().unwrap();
        assert_eq!(
            host.wait_direct_group(group).now_or_never(),
            Some(Ok(())),
            "adoption must not create a new direct child"
        );
        let command = shell
            .start("exec 3>&-; jobs; wait; echo waited=$?")
            .unwrap();
        ex.drive(256);
        assert_eq!(command.now_or_never(), Some(0));
        assert_eq!(captured.bytes(), b"READY\nwaited=0\n");
        let mut byte = [0];
        assert!(reader.read(&mut byte).now_or_never().is_none());
        release.cancel();
        ex.drive(256);
        assert_eq!(reader.read(&mut byte).now_or_never(), Some(Ok(0)));
        assert_eq!(host.retained_count(), 0);
        assert!(host.0.groups.borrow().is_empty());
        let closing = shell.clone();
        let cleanup = ex.spawn(async move { closing.shutdown().await });
        ex.drive(256);
        assert!(cleanup.is_finished());
        drop(shell);
        assert_eq!(ex.drive(256).pending, 0);
    }
}
