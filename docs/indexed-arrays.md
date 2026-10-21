# Indexed arrays

The shell stores a scalar or a sparse indexed array in one binding map. Scalar reads select element zero. Indexed arrays do not enter child-process environments.

The supported assignment forms are dense compound lists, individual numeric subscripts, negative subscripts relative to the highest index, and `+=`. Compound words use the existing field-expansion path. A scalar assignment to an existing array changes only element zero. Compound replacement clears the previous elements, while compound append starts after the highest index. Element assignment expands its right-hand side before evaluating the subscript. An invalid negative assignment ends the read unit with status 1; relative reads work even when the highest index is the largest signed 64-bit value.

Direct element expansion, `[@]`, `[*]`, element counts, and element lengths use the same binding. Quoted `[@]` preserves separate fields and empty elements. Quoted `[*]` joins with the first scalar IFS character. Array-valued IFS disables field splitting, including when the array is empty. Raw-byte star-join behavior for array-valued IFS remains outside this UTF-8 representation. Sparse traversal follows ascending numeric indices.

## Storage and restoration

`state/binding.rs` defines `Binding::Scalar` and `Binding::Indexed`. Indexed bindings hold an `Rc` of an ordered sparse map with cached storage accounting. Snapshots share the map until an admitted write copies it. Prefix and local restoration save the complete binding, not just element zero. Readonly checks remain in state.

`interpreter/indexed.rs` expands assignment operands and admits retained strings and map nodes before mutation. It installs complete bindings through `PrefixFrame::reserve` and `PrefixFrame::set_binding`. `PrefixFrame::commit` transfers positive retained growth to a local binding's storage allocation. Existing scalar write paths admit any indexed copy before changing element zero.

Future internal producers such as `BASH_REMATCH` can construct `Indexed`, insert owned strings, and install `Binding::Indexed` through the same state-owned frame. They must admit element strings, map nodes, keys, cooperative work, and frame storage before allocation or mutation. This change does not produce regex captures. The internal constructors are crate-visible; this is not a new public package API.

## Remaining forms

Explicit compound subscripts such as `a=([5]=value)`, array slices, index-name expansion, array operators and transformations, indexed `unset`, declaration array flags, associative arrays, and arithmetic array lvalues remain outside this bounded implementation. Compound subscript spellings are not interpreted as indexed entries yet. Indexed and append assignments used as temporary command prefixes remain unsupported.

The implementation is original local code. `sources.lock.json:shellIndexedArrays` records its classification. The [evidence receipt](evidence/indexed-arrays.json) records frozen compatibility gains, exact identities, and qualification commands. Explicit-name `declare -p` and `typeset -p` are a separately serialized follow-up. The Approved [byte-fields item](../plans/004-own-shell.md#word-fields-carry-bytes-not-utf-8-string) tracks exact scored cases that need a non-UTF8 representation. It does not count custom probes as scored failures.
