use super::*;

#[test]
fn srandom_recorded_semantics() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../scripts/fixtures/shell-srandom.json"
    ))
    .unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let rig = Rig::new(Limits::default());
        let status = rig.run(case["script"].as_str().unwrap());
        let observed = (status, rig.output.bytes(), rig.errors.bytes());
        let expected = (
            case["status"].as_i64().unwrap() as i32,
            case["stdout"].as_str().unwrap().as_bytes().to_vec(),
            case["stderr"].as_str().unwrap().as_bytes().to_vec(),
        );
        assert_eq!(observed, expected, "SRANDOM control {}", case["id"]);
    }
}

#[test]
fn srandom_dynamic_snapshots_respect_storage_limits_before_dispatch() {
    for script in [
        "args $SRANDOM",
        "args ${#SRANDOM}",
        "args ${SRANDOM:0:1}",
        "args $((SRANDOM))",
    ] {
        let rig = Rig::new(Limits {
            expansion_bytes: 16,
            ..Limits::default()
        });
        assert_eq!(rig.run(script), 2, "{script}");
        assert!(rig.calls.borrow().is_empty());
        assert_eq!(rig.run("args recovered"), 0);
    }
}
