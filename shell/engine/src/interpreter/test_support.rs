use super::{Cancel, Endpoint, FdTable, SpawnRequest};
use futures::{FutureExt, future::LocalBoxFuture};

/// A descriptor table holding only stdin, stdout and stderr.
pub(crate) fn standard_fds(stdin: Endpoint, stdout: Endpoint, stderr: Endpoint) -> FdTable {
    let mut fds = FdTable::default();
    fds.insert(0, stdin);
    fds.insert(1, stdout);
    fds.insert(2, stderr);
    fds
}

/// A program that parks until `gate` is cancelled. It exits 0 when released
/// and 130 when its own cancellation wins.
pub(crate) fn parked_until(
    gate: Cancel,
) -> impl Fn(SpawnRequest, Cancel) -> LocalBoxFuture<'static, i32> + 'static {
    move |_, cancel| {
        let gate = gate.clone();
        async move {
            if cancel.run(gate.cancelled()).await.is_ok() {
                0
            } else {
                130
            }
        }
        .boxed_local()
    }
}
