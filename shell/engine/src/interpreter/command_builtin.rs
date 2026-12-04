//! Original `command` adapter. Dispatch stays in the interpreter so bypassing a
//! function does not create a subshell or change positional/local ownership.
use super::*;

pub(super) struct Options {
    pub(super) query: bool,
    pub(super) verbose: bool,
    pub(super) default_path: bool,
    pub(super) operands: usize,
}

pub(super) async fn options(
    args: &[String],
    fds: &Descriptors,
    context: &Context,
    work: &mut expand::Work,
) -> Result<Options, i32> {
    let mut options = Options {
        query: false,
        verbose: false,
        default_path: false,
        operands: 0,
    };
    for arg in args {
        if arg == "--" {
            options.operands += 1;
            break;
        }
        if !arg.starts_with('-') || arg == "-" {
            break;
        }
        for flag in arg[1..].bytes() {
            work.checkpoint(&context.cancel)
                .await
                .map_err(admission_status)?;
            match flag {
                b'p' => options.default_path = true,
                b'v' => {
                    options.query = true;
                    options.verbose = false;
                }
                b'V' => {
                    options.query = true;
                    options.verbose = true;
                }
                _ => {
                    diagnostic(fds, context, b"command: invalid option\ncommand: usage: command [-pVv] command [arg ...]\n").await?;
                    return Err(2);
                }
            }
        }
        options.operands += 1;
    }
    Ok(options)
}

pub(super) async fn diagnostic(
    fds: &Descriptors,
    context: &Context,
    bytes: &[u8],
) -> Result<(), i32> {
    let error = fds.borrow().get(2);
    if let Some(error) = error {
        error
            .write_all(bytes, &context.cancel)
            .await
            .map_err(|error| error.status())?;
    }
    Ok(())
}

/// Stream the diagnostic without allocating another copy of an admitted path.
pub(super) async fn execution_failure(
    fds: &Descriptors,
    context: &Context,
    name: &str,
    reason: &[u8],
    line: Option<usize>,
) -> Result<(), i32> {
    if context.reader.filename().is_some() {
        eval::Diagnostic::new(name, line, fds, context)
            .prefix()
            .await?;
    } else {
        diagnostic(fds, context, b"/usr/bin/bash: ").await?;
    }
    diagnostic(fds, context, name.as_bytes()).await?;
    diagnostic(fds, context, b": ").await?;
    diagnostic(fds, context, reason).await?;
    diagnostic(fds, context, b"\n").await
}

pub(super) async fn output(fds: &Descriptors, context: &Context, bytes: &[u8]) -> Result<(), i32> {
    let output = fds.borrow().get(1).ok_or(1)?;
    output
        .write_all(bytes, &context.cancel)
        .await
        .map_err(|error| error.status())
}

pub(super) struct PathStorage {
    _local: crate::exec::StorageAllocation,
    _global: crate::exec::Allocation,
}

pub(super) struct PathString {
    pub(super) text: String,
    storage: PathStorage,
}
impl PathString {
    pub(super) fn into_parts(self) -> (String, PathStorage) {
        (self.text, self.storage)
    }
}

/// PATH has its own live-byte ceiling, independent from argv admission. Scan
/// fuel is cumulative for the whole command; string tickets refund on drop and
/// also reserve the session-wide execution budget before each allocation.
pub(super) struct LookupWork {
    storage: crate::exec::StorageBudget,
    scan: expand::Work,
}
impl LookupWork {
    pub(super) fn new(limits: &Limits) -> Self {
        Self {
            storage: crate::exec::StorageBudget::new(limits.path_bytes),
            scan: expand::Work::new(limits.path_bytes.saturating_add(limits.arguments), 0, 0),
        }
    }
    fn admit(&self, bytes: usize, context: &Context) -> Result<PathStorage, i32> {
        let local = self.storage.admit(bytes)?;
        let global = context.evaluation.admit_execution(bytes)?;
        Ok(PathStorage {
            _local: local,
            _global: global,
        })
    }
    fn copy(&self, text: &str, context: &Context) -> Result<PathString, i32> {
        let storage = self.admit(text.len(), context)?;
        Ok(PathString {
            text: text.to_owned(),
            storage,
        })
    }
    fn join(&self, prefix: &str, name: &str, context: &Context) -> Result<PathString, i32> {
        let separator = if prefix.ends_with('/') { "" } else { "/" };
        let bytes = prefix
            .len()
            .checked_add(separator.len())
            .and_then(|bytes| bytes.checked_add(name.len()))
            .ok_or(2)?;
        let storage = self.admit(bytes, context)?;
        let mut text = String::with_capacity(bytes);
        text.push_str(prefix);
        text.push_str(separator);
        text.push_str(name);
        Ok(PathString { text, storage })
    }
}

pub(super) enum Resolution {
    Executable(PathString),
    NonExecutable(PathString, &'static [u8]),
    Missing,
}

/// Ask the process host's executable registry for X_OK. This is deliberately
/// not a spawn probe: each request is cancellable and uses the host's shared
/// admission and readiness path.
pub(super) async fn executable(
    name: &str,
    state: &SharedState,
    default_path: bool,
    path_override: Option<&str>,
    context: &Context,
    work: &mut LookupWork,
) -> Result<Resolution, i32> {
    if name.is_empty() {
        return Ok(Resolution::Missing);
    }
    ExecutableSearch::new(name, state, default_path, path_override, context, work)?
        .next(name, false, context, work)
        .await
}

pub(super) struct ExecutableSearch {
    cwd: String,
    path: String,
    path_unset: bool,
    explicit: bool,
    cursor: usize,
    _storage: PathStorage,
}
impl ExecutableSearch {
    pub(super) fn new(
        name: &str,
        state: &SharedState,
        default_path: bool,
        path_override: Option<&str>,
        context: &Context,
        work: &LookupWork,
    ) -> Result<Self, i32> {
        let explicit = name.contains('/');
        let state = state.borrow();
        let environment_path = path_override.or_else(|| state.scalar_parameter("PATH"));
        let path_unset = environment_path.is_none() && !default_path;
        // Slash operands do not consult PATH, even for resource admission.
        let path = if explicit {
            ""
        } else if default_path {
            "/usr/bin:/bin"
        } else {
            environment_path.unwrap_or(".")
        };
        let storage = work.admit(cwd_storage(&state.cwd, path)?, context)?;
        Ok(Self {
            cwd: state.cwd.clone(),
            path: path.to_owned(),
            path_unset,
            explicit,
            cursor: 0,
            _storage: storage,
        })
    }
    pub(super) async fn next(
        &mut self,
        name: &str,
        all: bool,
        context: &Context,
        work: &mut LookupWork,
    ) -> Result<Resolution, i32> {
        if name.is_empty() || (all && self.path_unset && !self.explicit) {
            return Ok(Resolution::Missing);
        }
        let mut fallback = FailedSearch::default();
        loop {
            let Some(candidate) = self.candidate(name, all, context, work)? else {
                return Ok(fallback.finish());
            };
            let resolution = candidate_resolution(
                candidate,
                &self.cwd,
                self.explicit,
                context,
                work,
                &mut fallback,
            )
            .await?;
            if let Some(resolution) = resolution {
                return Ok(resolution);
            }
            if self.explicit {
                return Ok(fallback.finish());
            }
        }
    }

    fn candidate(
        &mut self,
        name: &str,
        all: bool,
        context: &Context,
        work: &LookupWork,
    ) -> Result<Option<PathString>, i32> {
        if self.explicit {
            return work.copy(name, context).map(Some);
        }
        let Some(directory) = path_entry(&self.path, &mut self.cursor, all) else {
            return Ok(None);
        };
        let prefix = if self.path_unset {
            self.cwd.as_str()
        } else if directory.is_empty() {
            "."
        } else {
            directory
        };
        work.join(prefix, name, context).map(Some)
    }
}

fn path_entry<'a>(path: &'a str, cursor: &mut usize, all: bool) -> Option<&'a str> {
    let remaining = path.get(*cursor..)?;
    let directory = remaining.split(':').next()?;
    let paired_empty =
        all && directory.is_empty() && (remaining == ":" || remaining.starts_with("::"));
    *cursor = cursor
        .saturating_add(directory.len())
        .saturating_add(1)
        .saturating_add(usize::from(paired_empty));
    Some(directory)
}

// Bash remembers the first existing candidate, including a directory. A
// directory before a non-runnable regular file suppresses that fallback;
// failed metadata lookups (e.g. ENOTDIR ancestors) do not.
#[derive(Default)]
struct FailedSearch {
    candidate: Option<PathString>,
    directory_seen: bool,
    directory_before_fallback: bool,
}
impl FailedSearch {
    fn remember(&mut self, candidate: PathString) {
        if self.candidate.is_some() {
            return;
        }
        self.directory_before_fallback = self.directory_seen;
        self.candidate = Some(candidate);
    }
    fn finish(self) -> Resolution {
        if self.directory_before_fallback {
            return Resolution::Missing;
        }
        self.candidate
            .map(|path| Resolution::NonExecutable(path, b"Permission denied"))
            .unwrap_or(Resolution::Missing)
    }
}

async fn candidate_resolution(
    candidate: PathString,
    cwd: &str,
    explicit: bool,
    context: &Context,
    work: &mut LookupWork,
    fallback: &mut FailedSearch,
) -> Result<Option<Resolution>, i32> {
    for _ in candidate.text.bytes() {
        work.scan
            .checkpoint(&context.cancel)
            .await
            .map_err(admission_status)?;
    }
    // Both owned copies are admitted before crossing the host boundary.
    // Retire their tickets with the completed/cancelled request, not after
    // the whole search. A retained fallback keeps its own separate ticket.
    let result = {
        let _request_storage = work.admit(cwd_storage(cwd, &candidate.text)?, context)?;
        context
            .cancel
            .run(
                context
                    .core
                    .host
                    .access(candidate.text.clone(), cwd.to_owned()),
            )
            .await
            .map_err(|_| context.cancel_status())?
    };
    match result {
        Ok(()) => Ok(Some(Resolution::Executable(candidate))),
        Err(ProcessError::Runtime(errno @ (2 | 31 | 44))) => {
            failed_candidate(candidate, cwd, explicit, errno, context, work, fallback).await
        }
        Err(ProcessError::Runtime(54)) if explicit => Ok(Some(Resolution::NonExecutable(
            candidate,
            b"Not a directory",
        ))),
        Err(ProcessError::Runtime(54)) => Ok(None),
        // A name the filesystem cannot resolve (ELOOP, ENAMETOOLONG). Bash's PATH search stats
        // each candidate and skips any that fails; an explicit path reaches execve, which
        // reports the errno and exits 126.
        Err(ProcessError::Runtime(32)) if explicit => Ok(Some(Resolution::NonExecutable(
            candidate,
            b"Too many levels of symbolic links",
        ))),
        Err(ProcessError::Runtime(37)) if explicit => Ok(Some(Resolution::NonExecutable(
            candidate,
            b"File name too long",
        ))),
        Err(ProcessError::Runtime(32 | 37)) => Ok(None),
        Err(_) => Err(2),
    }
}

async fn failed_candidate(
    candidate: PathString,
    cwd: &str,
    explicit: bool,
    errno: i32,
    context: &Context,
    work: &LookupWork,
    fallback: &mut FailedSearch,
) -> Result<Option<Resolution>, i32> {
    // Metadata only classifies failure; it NEVER admits execution.
    // Absolute candidates can be borrowed without another copy.
    let absolute = if candidate.text.starts_with('/') {
        None
    } else {
        Some(work.join(cwd, &candidate.text, context)?)
    };
    let path = absolute
        .as_ref()
        .map(|path| path.text.as_str())
        .unwrap_or(&candidate.text);
    let metadata = context
        .cancel
        .run(context.fs().stat(path, true))
        .await
        .map_err(|_| context.cancel_status())?;
    Ok(classify_failed_candidate(
        candidate, explicit, errno, metadata, fallback,
    ))
}

fn classify_failed_candidate(
    candidate: PathString,
    explicit: bool,
    errno: i32,
    metadata: Result<io::FileMetadata, io::IoError>,
    fallback: &mut FailedSearch,
) -> Option<Resolution> {
    if matches!(&metadata, Ok(metadata) if metadata.kind == io::FileKind::Directory) {
        if explicit {
            return Some(Resolution::NonExecutable(candidate, b"Is a directory"));
        }
        fallback.directory_seen = true;
        return None;
    }
    if metadata.is_ok() {
        fallback.remember(candidate);
        return None;
    }
    if matches!(metadata, Err(io::IoError::NotDirectory)) && explicit {
        return Some(Resolution::NonExecutable(candidate, b"Not a directory"));
    }
    if matches!(metadata, Err(io::IoError::NotFound)) && errno == 44 {
        return None;
    }
    if !explicit {
        return None;
    }
    let reason = if errno == 31 {
        b"Is a directory".as_slice()
    } else {
        b"Permission denied".as_slice()
    };
    Some(Resolution::NonExecutable(candidate, reason))
}

fn cwd_storage(cwd: &str, path: &str) -> Result<usize, i32> {
    cwd.len().checked_add(path.len()).ok_or(2)
}

pub(super) async fn hashed(
    name: &str,
    state: &SharedState,
    context: &Context,
    work: &mut expand::Work,
) -> Result<Option<Rc<crate::state::command_hash::Entry>>, i32> {
    if name.contains('/') {
        return Ok(None);
    }
    let table = state.borrow().command_hash.clone();
    table
        .find(name, &context.cancel, work)
        .await
        .map_err(admission_status)
}
pub(super) async fn hash_description(
    name: &str,
    path: &str,
    verbose: bool,
    fds: &Descriptors,
    context: &Context,
    work: &mut expand::Work,
) -> Result<(), i32> {
    for _ in path.bytes() {
        work.checkpoint(&context.cancel)
            .await
            .map_err(admission_status)?;
    }
    if verbose {
        output(fds, context, name.as_bytes()).await?;
        output(fds, context, b" is hashed (").await?;
    }
    output(fds, context, path.as_bytes()).await?;
    if verbose {
        output(fds, context, b")").await?;
    }
    output(fds, context, b"\n").await
}

pub(super) async fn query(
    args: &[String],
    options: &Options,
    state: &SharedState,
    fds: &Descriptors,
    context: &Context,
    work: &mut expand::Work,
) -> Result<Outcome, i32> {
    let mut found = args.is_empty();
    let mut lookup = LookupWork::new(context.limits());
    for name in args {
        for _ in name.bytes() {
            work.checkpoint(&context.cancel)
                .await
                .map_err(admission_status)?;
        }
        let function = state.borrow().functions().get(name).cloned();
        let command = commands::lookup(name);
        if command.is_some_and(commands::Command::query_keyword) {
            output(fds, context, name.as_bytes()).await?;
            output(
                fds,
                context,
                if options.verbose {
                    b" is a shell keyword\n"
                } else {
                    b"\n"
                },
            )
            .await?;
        } else if let Some(function) = function {
            output(fds, context, name.as_bytes()).await?;
            output(
                fds,
                context,
                if options.verbose {
                    b" is a function\n"
                } else {
                    b"\n"
                },
            )
            .await?;
            if options.verbose {
                function_description(name, &function, fds, context, work).await?;
            }
        } else if commands::enabled(name, state.borrow().disabled_builtins) {
            output(fds, context, name.as_bytes()).await?;
            output(
                fds,
                context,
                if options.verbose {
                    b" is a shell builtin\n"
                } else {
                    b"\n"
                },
            )
            .await?;
        } else if let Some(entry) = hashed(name, state, context, work).await? {
            hash_description(name, &entry.path, options.verbose, fds, context, work).await?;
        } else {
            let resolution = executable(
                name,
                state,
                options.default_path,
                None,
                context,
                &mut lookup,
            )
            .await?;
            let path = match resolution {
                Resolution::Executable(path) => path,
                Resolution::NonExecutable(_, _) if name.contains('/') => {
                    query_not_found(fds, context, name, options.verbose).await?;
                    continue;
                }
                Resolution::NonExecutable(path, _) => path,
                Resolution::Missing => {
                    query_not_found(fds, context, name, options.verbose).await?;
                    continue;
                }
            };
            let display_path =
                if options.verbose && !name.contains('/') && !path.text.starts_with('/') {
                    let state = state.borrow();
                    // Remove only the initial ./; retain remaining PATH spelling.
                    let relative = path.text.strip_prefix("./").unwrap_or(&path.text);
                    lookup.join(&state.cwd, relative, context)?
                } else {
                    path
                };
            if options.verbose {
                output(fds, context, name.as_bytes()).await?;
                output(fds, context, b" is ").await?;
            }
            output(fds, context, display_path.text.as_bytes()).await?;
            output(fds, context, b"\n").await?;
        }
        found = true;
    }
    Ok(Outcome::status(i32::from(!found)))
}

async fn query_not_found(
    fds: &Descriptors,
    context: &Context,
    name: &str,
    verbose: bool,
) -> Result<(), i32> {
    if !verbose {
        return Ok(());
    }
    diagnostic(fds, context, b"command: ").await?;
    diagnostic(fds, context, name.as_bytes()).await?;
    diagnostic(fds, context, b": not found\n").await
}

#[cfg(test)]
mod tests;

pub(super) async fn function_description(
    name: &str,
    function: &StoredFunction,
    fds: &Descriptors,
    context: &Context,
    work: &mut expand::Work,
) -> Result<(), i32> {
    let rendered = match context.render_function(name, function, work) {
        Ok(rendered) => rendered,
        Err(_) => return function_description_failure(fds, context).await,
    };
    output(fds, context, rendered.text.as_bytes()).await?;
    output(fds, context, b"\n").await?;
    Ok(())
}

async fn function_description_failure(fds: &Descriptors, context: &Context) -> Result<(), i32> {
    if context.cancel.is_cancelled() {
        return Err(context.cancel_status());
    }
    diagnostic(
        fds,
        context,
        b"command: function description exceeds memory or print-work limit\n",
    )
    .await?;
    Err(2)
}
