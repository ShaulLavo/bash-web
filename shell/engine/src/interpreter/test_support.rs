use super::{Endpoint, FdTable};

/// A descriptor table holding only stdin, stdout and stderr.
pub(crate) fn standard_fds(stdin: Endpoint, stdout: Endpoint, stderr: Endpoint) -> FdTable {
    let mut fds = FdTable::default();
    fds.insert(0, stdin);
    fds.insert(1, stdout);
    fds.insert(2, stderr);
    fds
}
