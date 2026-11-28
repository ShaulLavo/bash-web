//! Test-only bridge from the shell's native process host to Waffle's program
//! families. It maps logical descriptor numbers and cancellation; every program
//! byte and status comes from the family crates themselves.
use futures::{FutureExt, future::LocalBoxFuture};
use shell_engine::process::{InProcessHost, SpawnRequest};
use std::rc::Rc;
use waffle_program_support::{executor::Cancel, io::FileSystem};

#[derive(Clone, Copy)]
enum Utility {
    Cat,
    Mkdir,
    Seq,
    Tail,
}

const PROGRAMS: [(&str, Utility); 4] = [
    ("cat", Utility::Cat),
    ("mkdir", Utility::Mkdir),
    ("seq", Utility::Seq),
    ("tail", Utility::Tail),
];
pub const PROGRAM_NAMES: [&str; 4] = ["cat", "mkdir", "seq", "tail"];

/// Register the moved families as external programs of the native test host.
pub fn register_in_process(
    host: &InProcessHost,
    directory: &str,
    filesystem: Rc<dyn FileSystem>,
    line_bytes: usize,
) {
    for (name, utility) in PROGRAMS {
        let filesystem = filesystem.clone();
        host.register(format!("{directory}/{name}"), move |request, cancel| {
            launch(utility, request, cancel, filesystem.clone(), line_bytes)
        });
    }
}

fn launch(
    utility: Utility,
    request: SpawnRequest,
    cancel: Cancel,
    filesystem: Rc<dyn FileSystem>,
    line_bytes: usize,
) -> LocalBoxFuture<'static, i32> {
    let invocation = waffle_coreutils::Invocation {
        args: request.argv[1..].to_vec(),
        env: request.env,
        cwd: request.cwd,
        fds: request.fds,
        context: waffle_coreutils::Context {
            cancel,
            filesystem,
            line_bytes,
        },
    };
    match utility {
        Utility::Cat => waffle_coreutils::cat(invocation).boxed_local(),
        Utility::Mkdir => waffle_coreutils::mkdir(invocation).boxed_local(),
        Utility::Seq => waffle_coreutils::seq(invocation).boxed_local(),
        Utility::Tail => waffle_coreutils::tail(invocation).boxed_local(),
    }
}
