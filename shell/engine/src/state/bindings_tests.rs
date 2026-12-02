//! Original ownership regressions for binding operations and restoration policies.
use super::*;
use futures::{FutureExt, task::noop_waker};
use std::{future::Future, task::Context};

pub(super) fn finish<T>(future: impl Future<Output = T>) -> T {
    let mut future = Box::pin(future);
    let waker = noop_waker();
    let mut context = Context::from_waker(&waker);
    for _ in 0..10_000 {
        if let std::task::Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
    }
    panic!("bounded binding operation did not finish");
}

fn ifs_members(state: &SharedState) -> IfsMembers {
    let mut work = Work::new(256, 0, 0);
    finish(State::admit_ifs_members(state, &Cancel::new(), &mut work))
        .unwrap_or_else(|_| panic!("short IFS fits"))
}

fn builtin(state: &SharedState, assigned: &[(String, String)]) -> PrefixFrame {
    let mut work = Work::new(65_536, 65_536, 0);
    PrefixFrame::builtin(state.clone(), assigned, &Cancel::new(), &mut work)
        .now_or_never()
        .expect("short binding replay must not yield")
        .unwrap_or_else(|_| panic!("short binding replay fits"))
}

#[test]
fn snapshot_reserves_copies_for_both_prefix_unwind_paths() {
    for builtin_prefix in [false, true] {
        let limit = 64 * 1024;
        let memory = crate::exec::StorageBudget::new(limit);
        let state = State::with_memory(memory.clone()).shared();
        state
            .borrow_mut()
            .assign_parameter("payload".into(), "x".repeat(32 * 1024))
            .unwrap();
        state
            .borrow_mut()
            .assign_parameter("x".into(), "outer".into())
            .unwrap();
        let frame = if builtin_prefix {
            builtin(&state, &[("x".into(), "inner".into())])
        } else {
            let frame = PrefixFrame::test_enter(state.clone());
            frame.reserve("x", "inner".len()).unwrap();
            frame
                .set("x".into(), "inner".into())
                .unwrap_or_else(|_| panic!("prefix fits"));
            frame
        };
        let mut work = Work::new(512, limit, 0);
        let child = finish(State::snapshot(&state, &Cancel::new(), &mut work))
            .unwrap_or_else(|_| panic!("prefix snapshot fits"));
        let pressure = memory.admit(limit - memory.observation().0).unwrap();
        drop(frame);
        assert_eq!(state.borrow().parameter("x"), "outer");
        assert_eq!(child.parameter("x"), "inner");
        assert!(child.variables.ordinary.copy_bytes() >= 32 * 1024);
        drop(pressure);
        drop(child);
        assert_state_drop_refunds(&memory, state);
    }
}

fn assert_startup_defaults(state: &State) {
    assert_eq!(state.bindings().len(), 6);
    assert_eq!(state.bindings()["_"], "bash");
    assert_eq!(state.bindings()["PS4"], "+ ");
    assert_eq!(state.bindings()["OPTIND"], "1");
    assert_eq!(state.bindings()["OPTERR"], "1");
}

#[test]
fn cli_environment_adds_nonexported_shell_defaults() {
    let mut state = State::default();
    state.initialize_cli_environment([("HOME".into(), "/home/test".into())]);
    assert_startup_defaults(&state);
    assert!(!state.bindings().contains_key("IFS"));
    assert_eq!(state.bindings()["PATH"], "/usr/bin:/bin");
    assert_eq!(
        state.environment(),
        BTreeMap::from([("HOME".into(), "/home/test".into())])
    );

    let mut inherited = State::default();
    inherited
        .initialize_cli_environment([("PATH".into(), String::new()), ("IFS".into(), ":".into())]);
    assert_eq!(inherited.bindings()["PATH"], "");
    assert_eq!(inherited.bindings()["PS4"], "+ ");
    assert_eq!(
        inherited.environment(),
        BTreeMap::from([("PATH".into(), String::new()), ("IFS".into(), ":".into())])
    );
    assert_eq!(inherited.parameter("IFS"), ":");
}

#[test]
fn runtime_environment_extends_defaults_exports_ifs_and_does_not_invent_path() {
    let mut state = State::default();
    state.inherit_environment([("HOME".into(), "/home/test".into())]);
    assert_startup_defaults(&state);
    assert_eq!(state.bindings()["IFS"], " \t\n");
    assert!(!state.bindings().contains_key("PATH"));
    assert_eq!(
        state.environment(),
        BTreeMap::from([
            ("HOME".into(), "/home/test".into()),
            ("IFS".into(), " \t\n".into())
        ])
    );

    let mut inherited = State::default();
    inherited.inherit_environment([("IFS".into(), ":".into()), ("PATH".into(), String::new())]);
    assert_eq!(inherited.bindings()["IFS"], ":");
    assert_eq!(inherited.bindings()["PS4"], "+ ");
    assert_eq!(inherited.environment()["PATH"], "");
}

#[test]
fn binding_views_and_environment_do_not_resolve_aliases_or_special_parameters() {
    let mut state = State::default();
    state.initialize_cli_environment([
        ("PWD".into(), "/raw".into()),
        ("EPOCHREALTIME".into(), "raw-clock".into()),
        ("alias".into(), "raw-alias".into()),
        ("target".into(), "resolved".into()),
    ]);
    state
        .declare_nameref("alias".into(), "target".into(), false)
        .unwrap();
    assert_eq!(state.parameter("alias"), "resolved");
    assert!(!state.bindings().contains_key("alias"));
    assert_eq!(state.namerefs()["alias"], "target");
    assert!(!state.environment().contains_key("alias"));
    assert_eq!(state.environment()["PWD"], "/raw");
    assert_eq!(state.parameter("PWD"), "/home/guest");
    assert_eq!(state.environment()["EPOCHREALTIME"], "raw-clock");
    assert!(state.dynamic_parameter("EPOCHREALTIME"));
}

#[test]
fn expansion_checks_readonly_but_builtin_replay_and_restore_are_privileged() {
    let state = State::default().shared();
    state
        .borrow_mut()
        .readonly("locked".into(), Some("caller".into()))
        .unwrap();
    let expansion = PrefixFrame::test_enter(state.clone());
    assert!(matches!(
        expansion.set("locked".into(), "rejected".into()),
        Err(Error::Readonly { name, .. }) if name == "locked"
    ));
    assert_eq!(state.borrow().bindings()["locked"], "caller");
    drop(expansion);

    // Represents a target made readonly after prefix preparation. Replay does
    // not add a second validation phase; neither does privileged restoration.
    let frame = builtin(&state, &[("locked".into(), "prepared".into())]);
    assert_eq!(state.borrow().bindings()["locked"], "prepared");
    assert_eq!(
        state
            .borrow_mut()
            .assign_parameter("locked".into(), "bad".into()),
        Err(1)
    );
    drop(frame);
    assert_eq!(state.borrow().bindings()["locked"], "caller");
    assert!(state.borrow().is_readonly("locked"));
}

#[test]
fn builtin_restores_scalar_values_without_rolling_back_attributes_or_namerefs() {
    let state = State::default().shared();
    for name in ["value", "alias"] {
        state
            .borrow_mut()
            .assign_parameter(name.into(), "caller".into())
            .unwrap();
    }
    let frame = builtin(
        &state,
        &[
            ("value".into(), "temporary".into()),
            ("alias".into(), "temporary".into()),
        ],
    );
    state.borrow_mut().export("value".into(), None).unwrap();
    state.borrow_mut().readonly("value".into(), None).unwrap();
    state
        .borrow_mut()
        .declare_nameref("alias".into(), "target".into(), false)
        .unwrap();
    drop(frame);
    assert_eq!(state.borrow().bindings()["value"], "caller");
    assert!(state.borrow().exported_bindings().contains("value"));
    assert!(state.borrow().is_readonly("value"));
    assert_eq!(state.borrow().bindings()["alias"], "caller");
    assert_eq!(state.borrow().namerefs()["alias"], "target");
}

#[test]
fn builtin_ifs_replay_keeps_cache_while_expansion_refreshes_and_restores_it() {
    let state = State::default().shared();
    state
        .borrow_mut()
        .assign_parameter("sep".into(), ":".into())
        .unwrap();
    state
        .borrow_mut()
        .declare_nameref("IFS".into(), "sep".into(), false)
        .unwrap();
    let members = ifs_members(&state);
    assert!(members.contains(':'));
    let separator = state.borrow().star_separator;
    let frame = builtin(&state, &[("IFS".into(), ",".into())]);
    assert_eq!(state.borrow().parameter("IFS"), ",");
    assert_eq!(state.borrow().star_separator, separator);
    assert_eq!(state.borrow().cached_ifs_members(), Some(members));
    drop(frame);
    assert_eq!(state.borrow().parameter("IFS"), ":");
    assert_eq!(state.borrow().cached_ifs_members(), Some(members));

    let frame = PrefixFrame::test_enter(state.clone());
    assert!(frame.set("IFS".into(), ",".into()).is_ok());
    // The effective target is sep, not IFS: even expansion leaves the IFS
    // special-variable cache alone when writing through this alias.
    assert_eq!(state.borrow().cached_ifs_members(), Some(members));
    drop(frame);
    // A direct IFS binding is separately exercised without changing the alias.
    let direct = State::default().shared();
    direct
        .borrow_mut()
        .assign_parameter("IFS".into(), ":".into())
        .unwrap();
    let frame = PrefixFrame::test_enter(direct.clone());
    assert!(frame.set("IFS".into(), ",".into()).is_ok());
    assert_eq!(direct.borrow().positional_separator(), Some(','));
    drop(frame);
    assert_eq!(direct.borrow().positional_separator(), Some(':'));
}

#[test]
fn nested_builtin_clock_guards_only_restore_the_hook_they_suspended() {
    let state = State::default().shared();
    let outer = builtin(&state, &[("EPOCHREALTIME".into(), "outer".into())]);
    let inner = builtin(&state, &[("EPOCHREALTIME".into(), "inner".into())]);
    assert_eq!(state.borrow().parameter("EPOCHREALTIME"), "inner");
    drop(inner);
    assert!(!state.borrow().dynamic_parameter("EPOCHREALTIME"));
    assert_eq!(state.borrow().parameter("EPOCHREALTIME"), "outer");
    drop(outer);
    assert!(state.borrow().dynamic_parameter("EPOCHREALTIME"));
    assert!(!state.borrow().bindings().contains_key("EPOCHREALTIME"));
}

#[test]
fn builtin_inside_expansion_routes_durable_writes_to_only_the_last_expansion_save() {
    let state = State::default().shared();
    state
        .borrow_mut()
        .assign_parameter("x".into(), "caller".into())
        .unwrap();
    state
        .borrow_mut()
        .declare_nameref("alias".into(), "x".into(), false)
        .unwrap();
    let outer = PrefixFrame::test_enter(state.clone());
    assert!(outer.set("x".into(), "outer".into()).is_ok());
    let inner = PrefixFrame::test_enter(state.clone());
    assert!(inner.set("alias".into(), "inner".into()).is_ok());
    let frame = builtin(
        &state,
        &[
            ("alias".into(), "first".into()),
            ("x".into(), "last".into()),
        ],
    );
    assert_eq!(state.borrow().parameter("x"), "last");
    state
        .borrow_mut()
        .assign_parameter("alias".into(), "durable".into())
        .unwrap();
    let mut work = Work::new(65_536, 65_536, 0);
    let child = finish(State::snapshot(&state, &Cancel::new(), &mut work))
        .unwrap_or_else(|_| panic!("snapshot fits"));
    assert_eq!(child.variables["x"], "durable");
    assert_eq!(child.prefixes[0]["x"].as_deref(), Some("caller"));
    assert_eq!(child.prefixes[1]["x"].as_deref(), Some("durable"));
    drop(frame);
    assert_eq!(state.borrow().parameter("x"), "inner");
    drop(inner);
    assert_eq!(state.borrow().parameter("x"), "durable");
    drop(outer);
    assert_eq!(state.borrow().parameter("x"), "caller");
}

/// A 64 KiB-budget state whose global `x` is `caller`.
fn caller_state_with_memory() -> (crate::exec::StorageBudget, SharedState) {
    let memory = crate::exec::StorageBudget::new(65_536);
    let state = State::with_memory(memory.clone()).shared();
    state
        .borrow_mut()
        .assign_parameter("x".into(), "caller".into())
        .unwrap();
    (memory, state)
}

#[test]
fn dropping_a_pending_builtin_restores_nested_function_bindings_and_refunds_storage() {
    let (memory, state) = caller_state_with_memory();
    let future_state = state.clone();
    let mut future = Box::pin(async move {
        let mut function =
            FunctionFrame::enter(future_state.clone(), vec!["argument".into()], 4).unwrap();
        function
            .prefixes(vec![("x".into(), "function".into())])
            .unwrap();
        future_state
            .borrow_mut()
            .declare_local("x".into(), None)
            .unwrap();
        assert_eq!(future_state.borrow().parameter("x"), "function");
        let _frame = builtin(&future_state, &[("x".into(), "builtin".into())]);
        futures::future::pending::<()>().await;
    });
    assert!(
        future
            .as_mut()
            .poll(&mut Context::from_waker(&noop_waker()))
            .is_pending()
    );
    assert_eq!(state.borrow().parameter("x"), "builtin");
    assert!(memory.observation().0 > 0);
    drop(future);
    assert_eq!(state.borrow().parameter("x"), "caller");
    assert!(state.borrow().positional().is_empty());
    assert!(state.borrow().locals.is_empty());
    assert!(!state.borrow().exported_bindings().contains("x"));
    assert_eq!(memory.observation().0, 0);
}

#[test]
fn partial_builtin_admission_rolls_back_before_returning_the_error() {
    let (memory, state) = caller_state_with_memory();
    let assigned = [("x".into(), "a".into()), ("missing".into(), "b".into())];
    // Exactly the first replay's cumulative work storage; the second key fails
    // after x has been installed. Its guard must restore before returning Err.
    let first = snapshot_node_bytes::<Option<String>>().unwrap_or_else(|_| panic!("node fits")) + 3;
    let mut work = Work::new(65_536, first, 0);
    let result = PrefixFrame::builtin(state.clone(), &assigned, &Cancel::new(), &mut work)
        .now_or_never()
        .expect("short admission must not yield");
    assert!(matches!(result, Err(Error::Status(2))));
    assert_eq!(work.storage_remaining, 0);
    assert_eq!(state.borrow().parameter("x"), "caller");
    assert!(!state.borrow().bindings().contains_key("missing"));
    assert_eq!(memory.observation().0, 0);
}

#[test]
fn indexed_commit_moves_unique_rc_and_copies_only_shared_snapshots() {
    let state = State::default().shared();
    let mut values = Indexed::default();
    values.insert(0, "old".into());
    state
        .borrow_mut()
        .variables
        .insert("a".into(), Binding::Indexed(Rc::new(values)));
    let address = |state: &SharedState| match &state.borrow().variables["a"] {
        Binding::Indexed(values) => Rc::as_ptr(values),
        _ => panic!("array expected"),
    };
    let original = address(&state);
    let mut completed =
        AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("undo frame fits"));
    completed.keep();
    let update = BindingUpdate::Element {
        index: 1,
        value: "new".into(),
    };
    assert_eq!(update.copy_bytes(state.borrow().binding("a")), 0);
    PrefixFrame::test_enter(state.clone())
        .commit_update("a".into(), update, &mut completed)
        .unwrap_or_else(|_| panic!("admitted update fits"));
    assert_eq!(address(&state), original);
    let saved = state.borrow().binding("a").unwrap().clone();
    let update = BindingUpdate::Element {
        index: 0,
        value: "child".into(),
    };
    assert_eq!(
        update.copy_bytes(state.borrow().binding("a")),
        saved.storage_bytes()
    );
    PrefixFrame::test_enter(state.clone())
        .commit_update("a".into(), update, &mut completed)
        .unwrap_or_else(|_| panic!("admitted update fits"));
    assert_ne!(address(&state), original);
    assert_eq!(saved.element(0), Some("old"));
    assert_eq!(state.borrow().array_element("a", 0), Some("child"));
}

#[test]
fn indexed_commit_local_admission_failure_refunds_frame_without_mutation() {
    let memory = crate::exec::StorageBudget::new(16_384);
    let state = State::default().shared();
    state.borrow_mut().memory = Some(memory.clone());
    state.borrow_mut().locals.push(BTreeMap::new());
    state
        .borrow_mut()
        .local("a".into(), "saved".into())
        .unwrap();
    let before = memory.observation().0;
    for _ in 0..8 {
        let frame = PrefixFrame::test_enter(state.clone());
        let mut completed =
            AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("undo frame fits"));
        frame.reserve("a", 0).unwrap();
        let update = BindingUpdate::Element {
            index: 1,
            value: "x".repeat(16_384),
        };
        assert!(matches!(
            frame.commit_update("a".into(), update, &mut completed),
            Err(Error::Status(crate::exec::RESOURCE_STATUS))
        ));
        assert_eq!(state.borrow().scalar_parameter("a"), Some("saved"));
        drop(completed);
        assert_eq!(
            memory.observation().0,
            before + state.borrow().prefix_capacity_bytes()
        );
    }
    drop(state);
    assert_eq!(memory.observation().0, 0);
}

fn commit_test_update(state: &SharedState, completed: &mut AssignmentFrame, update: BindingUpdate) {
    let mut work = Work::new(65_536, 65_536, 0);
    let (_, storage) = state
        .borrow()
        .admit_binding_update("a", &update, &mut work)
        .unwrap_or_else(|_| panic!("short update fits"));
    let retained = update.undo_bytes(state.borrow().binding("a"));
    completed
        .reserve("a", retained)
        .unwrap_or_else(|_| panic!("undo fits"));
    let frame = PrefixFrame::test_enter(state.clone());
    frame.reserve("a", storage).unwrap();
    frame
        .commit_update("a".into(), update, completed)
        .unwrap_or_else(|_| panic!("admitted update fits"));
}

#[test]
fn completed_undo_is_excluded_from_admitted_snapshots() {
    let state = State::default().shared();
    state
        .borrow_mut()
        .assign_parameter("a".into(), "caller".into())
        .unwrap();
    let mut completed =
        AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("undo fits"));
    commit_test_update(
        &state,
        &mut completed,
        BindingUpdate::Element {
            index: 1,
            value: "new".into(),
        },
    );
    let mut work = Work::new(65_536, 65_536, 0);
    let mut child = finish(State::snapshot(&state, &Cancel::new(), &mut work))
        .unwrap_or_else(|_| panic!("snapshot fits"));
    assert!(child.assignment_undo.0.upgrade().is_none());
    child.assign_parameter("a".into(), "child".into()).unwrap();
    drop(child);
    drop(completed);
    assert_eq!(
        state.borrow().binding("a"),
        Some(&Binding::Scalar("caller".into()))
    );
}

#[test]
fn completed_local_undo_restores_all_updates_and_refunds_exact_storage() {
    let memory = crate::exec::StorageBudget::new(65_536);
    let state = State::with_memory(memory.clone()).shared();
    let function = FunctionFrame::enter(state.clone(), Vec::new(), usize::MAX).unwrap();
    state.borrow_mut().local("a".into(), "old".into()).unwrap();
    let before = memory.observation().0;
    for _ in 0..8 {
        let mut completed =
            AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("undo fits"));
        for value in ["long".repeat(1000), "".into(), "short".into()] {
            commit_test_update(
                &state,
                &mut completed,
                BindingUpdate::Element { index: 0, value },
            );
        }
        drop(completed);
        assert_eq!(state.borrow().scalar_parameter("a"), Some("old"));
        assert_eq!(
            memory.observation().0,
            before + state.borrow().prefix_capacity_bytes()
        );
    }
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

#[test]
fn last_argument_moves_its_existing_string_into_binding_storage() {
    let mut state = State::default();
    let value = "x".repeat(4096);
    let allocation = value.as_ptr();
    assert!(!state.last_argument_needs_admission());
    state
        .publish_last_argument(value)
        .unwrap_or_else(|_| panic!("ordinary publication fits"));
    assert_eq!(state.bindings()["_"].as_str().as_ptr(), allocation);
    let next = "y".repeat(4096);
    let allocation = next.as_ptr();
    state
        .publish_last_argument(next)
        .unwrap_or_else(|_| panic!("ordinary publication fits"));
    assert_eq!(state.bindings()["_"].as_str().as_ptr(), allocation);
}

/// A function-local array whose slot 9 holds a one-byte value with 8192 bytes
/// of capacity, committed and kept by an earlier assignment.
fn local_array_with_large_slot(state: &SharedState) {
    state
        .borrow_mut()
        .local("a".into(), "local".into())
        .unwrap();
    let mut value = String::with_capacity(8192);
    value.push('z');
    let mut values = Indexed::default();
    values.insert(0, "zero".into());
    values.insert(9, value);
    let mut seed = AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("seed fits"));
    commit_test_update(
        state,
        &mut seed,
        BindingUpdate::Replace(Binding::Indexed(Rc::new(values))),
    );
    seed.keep();
}

/// Publish `a=durable` as an arithmetic or default-value expansion would.
fn durable_scalar(state: &SharedState) {
    let mut work = Work::new(65_536, 65_536, 0);
    state
        .borrow()
        .admit_assignment_storage("a", 7, &mut work)
        .unwrap_or_else(|_| panic!("durable write fits"));
    state
        .borrow_mut()
        .assign_parameter("a".into(), "durable".into())
        .unwrap();
}

fn assert_large_slot_restored_with_durable_zero(state: &SharedState) {
    let state = state.borrow();
    let binding = state.binding("a").unwrap();
    assert_eq!(binding.slot(9).unwrap().capacity(), 8192);
    assert_eq!(binding.count(), 2);
    assert_eq!(state.scalar_parameter("a"), Some("durable"));
}

const LOCAL_ARRAY_MEMORY_LIMIT: usize = 65_536;

fn local_array_assignment() -> (
    crate::exec::StorageBudget,
    SharedState,
    FunctionFrame,
    AssignmentFrame,
) {
    let memory = crate::exec::StorageBudget::new(LOCAL_ARRAY_MEMORY_LIMIT);
    let state = State::with_memory(memory.clone()).shared();
    let function = FunctionFrame::enter(state.clone(), Vec::new(), usize::MAX).unwrap();
    local_array_with_large_slot(&state);
    let completed = AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("undo fits"));
    (memory, state, function, completed)
}

fn rollback_with_full_budget(
    memory: &crate::exec::StorageBudget,
    state: &SharedState,
    completed: AssignmentFrame,
) {
    let filler = memory
        .admit(LOCAL_ARRAY_MEMORY_LIMIT - memory.observation().0)
        .unwrap();
    drop(completed);
    assert_large_slot_restored_with_durable_zero(state);
    drop(filler);
}

#[test]
fn durable_scalar_preserves_unrelated_local_undo_capacity_until_rollback() {
    let (memory, state, function, mut completed) = local_array_assignment();
    replace_large_slot(&state, &mut completed);
    let before = state.borrow().held_local_value("a");
    durable_scalar(&state);
    // The durable write prices only the live array, so the local ticket no
    // longer covers the retained 8192-byte inverse that rollback reinstalls.
    assert!(state.borrow().held_local_value("a") < before);
    rollback_with_full_budget(&memory, &state, completed);
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

#[test]
fn durable_scalar_preserves_replaced_local_array_until_rollback() {
    let (memory, state, function, mut completed) = local_array_assignment();
    let mut small = Indexed::default();
    small.insert(0, "small".into());
    commit_test_update(
        &state,
        &mut completed,
        BindingUpdate::Replace(Binding::Indexed(Rc::new(small))),
    );
    durable_scalar(&state);
    rollback_with_full_budget(&memory, &state, completed);
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

#[test]
fn kept_assignments_under_an_exhausted_budget_only_shrink_local_tickets() {
    let (memory, state, function, mut completed) = local_array_assignment();
    replace_large_slot(&state, &mut completed);
    durable_scalar(&state);
    let filler = memory
        .admit(LOCAL_ARRAY_MEMORY_LIMIT - memory.observation().0)
        .unwrap();
    completed.keep();
    drop(completed);
    assert_eq!(state.borrow().array_element("a", 9), Some("small"));
    assert_eq!(state.borrow().scalar_parameter("a"), Some("durable"));
    let live = state.borrow().binding("a").unwrap().storage_bytes();
    assert_eq!(state.borrow().held_local_value("a"), live);
    drop(filler);
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

pub(super) fn assert_state_drop_refunds(memory: &crate::exec::StorageBudget, state: SharedState) {
    assert_eq!(
        memory.observation().0,
        state.borrow().prefix_capacity_bytes()
    );
    drop(state);
    assert_eq!(memory.observation().0, 0);
}

#[test]
fn typed_reference_snapshot_reader_does_not_force_allocating_small_inverse_rollback() {
    let (memory, state, function, mut completed) = local_array_assignment();
    replace_large_slot(&state, &mut completed);
    let mut work = Work::new(100_000, 100_000, 0);
    let reader = finish(State::snapshot(&state, &Cancel::new(), &mut work))
        .unwrap_or_else(|_| panic!("snapshot fits"));
    {
        let state = state.borrow();
        let Binding::Indexed(values) = &state.variables["a"] else {
            panic!("array expected")
        };
        assert_eq!(
            Rc::strong_count(values),
            1,
            "public snapshot detached the live tree"
        );
    }
    let pressure = memory
        .admit(LOCAL_ARRAY_MEMORY_LIMIT - memory.observation().0)
        .unwrap();
    drop(completed);
    assert_eq!(state.borrow().array_element("a", 9), Some("z"));
    assert_eq!(reader.array_element("a", 9), Some("small"));
    drop(pressure);
    drop(reader);
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

fn write_selected(state: &SharedState, place: &Place, value: &str) -> Result<(), Error> {
    let mut work = Work::new(2_000_000, 2_000_000, 0);
    finish(State::write_element(
        state,
        place,
        BindingUpdate::Element {
            index: place.index.unwrap(),
            value: value.into(),
        },
        &Cancel::new(),
        &mut work,
    ))
}

#[test]
fn typed_reference_durable_element_amends_nested_prefixes_and_completed_inverse() {
    let memory = crate::exec::StorageBudget::new(4_194_304);
    let state = State::with_memory(memory.clone()).shared();
    let function = FunctionFrame::enter(state.clone(), Vec::new(), usize::MAX).unwrap();
    local_array_with_large_slot(&state);
    let mut completed =
        AssignmentFrame::enter(state.clone()).unwrap_or_else(|_| panic!("undo fits"));
    commit_test_update(
        &state,
        &mut completed,
        BindingUpdate::Element {
            index: 0,
            value: "temporary".into(),
        },
    );
    let outer = PrefixFrame::test_enter(state.clone());
    outer.reserve("a", 16_384).unwrap();
    assert!(outer.set("a".into(), "outer".into()).is_ok());
    let inner = PrefixFrame::test_enter(state.clone());
    inner.reserve("a", 16_384).unwrap();
    assert!(inner.set("a".into(), "inner".into()).is_ok());
    let place = Place {
        name: "a".into(),
        index: Some(9),
        owner: state.borrow().reference_owner("a"),
    };
    write_selected(&state, &place, "durable").unwrap_or_else(|_| panic!("selected store fits"));
    drop(inner);
    assert_eq!(state.borrow().scalar_parameter("a"), Some("outer"));
    assert_eq!(state.borrow().array_element("a", 9), Some("durable"));
    drop(outer);
    drop(completed);
    assert_eq!(state.borrow().scalar_parameter("a"), Some("zero"));
    assert_eq!(state.borrow().array_element("a", 9), Some("durable"));
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

#[test]
fn typed_reference_selected_index_survives_current_local_recreation_and_owner_reveal() {
    let memory = crate::exec::StorageBudget::new(65_536);
    let state = State::with_memory(memory.clone()).shared();
    state
        .borrow_mut()
        .assign_parameter("a".into(), "global".into())
        .unwrap();
    let outer = FunctionFrame::enter(state.clone(), Vec::new(), usize::MAX).unwrap();
    state
        .borrow_mut()
        .local("a".into(), "local".into())
        .unwrap();
    let place = Place {
        name: "a".into(),
        index: Some(2),
        owner: state.borrow().reference_owner("a"),
    };
    state.borrow_mut().unset_variable("a").unwrap();
    write_selected(&state, &place, "recreated").unwrap_or_else(|_| panic!("selected store fits"));
    assert_eq!(state.borrow().array_element("a", 2), Some("recreated"));
    let prefix = PrefixFrame::test_enter(state.clone());
    assert!(prefix.set("a".into(), "temporary".into()).is_ok());
    let inner = FunctionFrame::enter(state.clone(), Vec::new(), usize::MAX).unwrap();
    state.borrow_mut().unset_variable("a").unwrap();
    assert_ne!(state.borrow().reference_owner("a"), place.owner);
    write_selected(&state, &place, "revealed").unwrap_or_else(|_| panic!("selected store fits"));
    drop(inner);
    drop(prefix);
    drop(outer);
    assert_eq!(state.borrow().scalar_parameter("a"), Some("global"));
    assert_eq!(state.borrow().array_element("a", 2), Some("revealed"));
    assert_state_drop_refunds(&memory, state);
}

#[test]
fn typed_reference_readonly_owner_blocks_element_store_and_removal() {
    let state = State::default().shared();
    state
        .borrow_mut()
        .readonly("a".into(), Some("locked".into()))
        .unwrap();
    let place = Place {
        name: "a".into(),
        index: Some(0),
        owner: state.borrow().reference_owner("a"),
    };
    for update in [
        BindingUpdate::Remove { index: 0 },
        BindingUpdate::Element {
            index: 0,
            value: "bad".into(),
        },
    ] {
        let mut work = Work::new(65_536, 65_536, 0);
        let result = finish(State::write_element(
            &state,
            &place,
            update,
            &Cancel::new(),
            &mut work,
        ));
        assert!(matches!(result, Err(Error::Readonly { name, .. }) if name == "a"));
        assert_eq!(state.borrow().scalar_parameter("a"), Some("locked"));
    }
}

#[test]
fn typed_reference_effect_cancel_after_yield_and_outside_refusal_are_atomic() {
    let (memory, state, function, completed) = local_array_assignment();
    let place = Place {
        name: "a".into(),
        index: Some(9),
        owner: state.borrow().reference_owner("a"),
    };
    let before = memory.observation().0;
    let cancel = Cancel::new();
    let mut work = Work::new(2_000_000, 2_000_000, 0);
    let mut pending = Box::pin(State::write_element(
        &state,
        &place,
        BindingUpdate::Remove { index: 9 },
        &cancel,
        &mut work,
    ));
    let waker = noop_waker();
    assert!(
        pending
            .as_mut()
            .poll(&mut Context::from_waker(&waker))
            .is_pending()
    );
    cancel.cancel();
    assert!(matches!(finish(pending), Err(Error::Status(130))));
    assert_eq!(memory.observation().0, before);
    let pressure = memory.admit(LOCAL_ARRAY_MEMORY_LIMIT - before).unwrap();
    assert!(matches!(
        write_selected(&state, &place, "rejected"),
        Err(Error::Status(crate::exec::RESOURCE_STATUS))
    ));
    assert_eq!(state.borrow().array_element("a", 9), Some("z"));
    drop(pressure);
    drop(completed);
    drop(function);
    assert_state_drop_refunds(&memory, state);
}

fn replace_large_slot(state: &SharedState, completed: &mut AssignmentFrame) {
    commit_test_update(
        state,
        completed,
        BindingUpdate::Element {
            index: 9,
            value: "small".into(),
        },
    );
}
