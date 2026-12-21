//! RFC 6902 changes to a JSON value: what the window is sent instead of a whole
//! block (`WIRE-2`), and what an AG-UI agent sends for its state (`AGU-3`).

use serde_json::Value;

/// The change from `old` to `new`, when sending it is worth it: its JSON is at
/// most half the length of `new`'s. `None`: send `new` whole.
pub fn delta(old: &Value, new: &Value) -> Option<Value> {
    let ops = json_patch::diff(old, new);
    let ops = serde_json::to_value(&ops).ok()?;
    let (a, b) = (serde_json::to_string(&ops).ok()?.len(), serde_json::to_string(new).ok()?.len());
    (a * 2 <= b).then_some(ops)
}

/// Apply `ops` to `doc`, all of them or none.
pub fn apply(doc: &mut Value, ops: &Value) -> Result<(), String> {
    let p: json_patch::Patch = serde_json::from_value(ops.clone()).map_err(|e| format!("not a JSON Patch: {e}"))?;
    json_patch::patch(doc, &p).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn large() -> Value {
        let mut m = serde_json::Map::new();
        for i in 0..40 {
            m.insert(format!("key{i}"), json!(format!("a longer value number {i}")));
        }
        Value::Object(m)
    }

    #[test]
    fn one_changed_leaf_is_one_replace() {
        let old = large();
        let mut new = old.clone();
        new["key7"] = json!("changed");
        let ops = delta(&old, &new).expect("worth sending");
        let list = ops.as_array().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["op"], "replace");
        assert_eq!(list[0]["path"], "/key7");
    }

    #[test]
    fn a_whole_new_value_is_sent_whole() {
        let old = json!({"a": 1});
        let new = json!({"b": "something quite different", "c": [1, 2, 3]});
        assert!(delta(&old, &new).is_none());
    }

    fn round_trip(old: &Value, new: &Value) {
        // Not every pair is small enough to pass `delta`; the patch itself must still hold.
        let ops = serde_json::to_value(json_patch::diff(old, new)).unwrap();
        let mut doc = old.clone();
        apply(&mut doc, &ops).unwrap();
        assert_eq!(&doc, new);
        if let Some(ops) = delta(old, new) {
            let mut doc = old.clone();
            apply(&mut doc, &ops).unwrap();
            assert_eq!(&doc, new);
        }
    }

    #[test]
    fn apply_of_delta_gives_the_new_value() {
        let old = large();
        let mut new = old.clone();
        new["key3"] = json!({"nested": [1, 2, 3]});
        new.as_object_mut().unwrap().remove("key9");
        new["extra"] = json!("added");
        round_trip(&old, &new);

        let rows = |n: usize| (0..n).map(|i| json!({"id": i, "label": format!("row number {i}")})).collect::<Vec<_>>();
        let old = json!({"rows": rows(30)});
        let mut new = old.clone();
        new["rows"][12]["label"] = json!("edited");
        new["rows"].as_array_mut().unwrap().remove(3);
        round_trip(&old, &new);

        let old = json!({"grid": [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12], [13, 14, 15, 16, 17, 18]], "title": "a title that is long enough"});
        let mut new = old.clone();
        new["grid"][1][2] = json!(99);
        round_trip(&old, &new);
        assert!(delta(&old, &new).is_some());
    }

    #[test]
    fn a_failing_op_leaves_the_document_unchanged() {
        let mut doc = json!({"a": 1});
        let ops = json!([
            {"op": "add", "path": "/b", "value": 2},
            {"op": "remove", "path": "/missing"}
        ]);
        assert!(apply(&mut doc, &ops).is_err());
        assert_eq!(doc, json!({"a": 1}));
    }

    #[test]
    fn a_non_array_is_refused() {
        let mut doc = json!({"a": 1});
        let err = apply(&mut doc, &json!({"op": "add", "path": "/b", "value": 2})).unwrap_err();
        assert!(err.starts_with("not a JSON Patch"));
        assert_eq!(doc, json!({"a": 1}));
    }
}
