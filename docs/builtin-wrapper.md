# Builtin wrapper

`builtin echo text` selects the existing shell builtin instead of an `echo`
function. The wrapper runs in its caller, so `cd`, `read`, scalar `printf -v`,
`shift`, `return`, loop control and `exit` keep their existing state and flow.
The wrapper does not parse another script or create a shell or function frame.

`builtin` and `builtin --` with no target return zero. Unknown names, keywords
and external commands return one without asking the process host to find or
spawn them. Invalid options return two. Target options pass through unchanged.
Wrapper operands use ordinary word expansion, including assignment-looking
words. This does not add declaration syntax through a wrapper.

Functions can shadow `builtin` itself. Each executed wrapper selects the next
lookup policy: `builtin command cat` permits external lookup, while
`command builtin cat` does not. Nested queries retain `command`'s existing query
rules. Iteration shares the command's work budget, yields for cancellation,
and consumes owned arguments without repeatedly moving the remaining vector.

Diagnostics use redirected stderr and a separate execution-input coordinate.
Lexical expansion-error lines are unchanged. Closed stderr is silent.
Invalid options retain status two when stderr is read-only or closed; diagnostic
cancellation returns 130 and a broken pipe returns 141.

## Boundaries

This is ordinary builtin-wrapper dispatch, not complete Bash builtin coverage.
The existing direct `exec` phase is not made callable through wrappers.
`command exec` keeps its historical external route; a builtin-only target with
no executable interpreter handler is rejected without host access. Existing
`eval`, `let` and declaration limitations are unchanged. Bash's `--help` text is
not implemented by this wrapper.

## Diagnostic coordinates

The parser records the first command element's endpoint separately from its
lexical expansion line. Root inputs use physical coordinates. Ordinary dollar
substitutions use a count-only traversal of the existing Bash-layout printer,
including connector kind and nested word widths. It emits no source and does
not reparse it. Backticks and deferred/fused inputs keep their raw/deescaped
coordinates. The lexer preserves backtick origin through its existing rewrite.

The interpreter resolves the command coordinate before expansion. Each child
substitution starts an immutable diagnostic frame at that resolved anchor.
Stored functions retain their definition frame; calls do not change the caller's
frame. Copies and parser admission include the fixed-size location fields.

The bounded 41 retained controls and 17 applicable discriminators are retained
preparation evidence, not complete location coverage. Four whole-output
differences remain in that set: unsupported `$LINENO`, and existing direct
`printf`, `command` and missing-external diagnostic formatting. This work does
not repair those commands.

The r3 repair counts lazy syntax without executing it, adds compound owner
locations, keeps heredoc delimiters separate from bodies, and removes an extra
function-layout newline after a heredoc. The conditional repair adds one root
construction coordinate for every evaluated operand in a `[[ ... ]]` command.
Physical inputs retain the parser's construction event. Canonical inputs use the
shared printer's expression-end cursor, excluding redirects. A skipped branch
can contribute to that coordinate without being evaluated. The interpreter sets
this body context before substitutions capture it; redirect preparation keeps
the immutable enclosing reader endpoint. The existing parsed read-unit metadata
owns that endpoint; it is not copied from lexical expansion-error lines.

All 20 source-backed conditional controls match whole Bash observations on native
and production Waffle in the bounded author check. This is not R1 clearance.
The r5 redirect repair keeps that endpoint in the input diagnostic frame and
selects it only for compound redirect substitutions. Function definitions retain
the definition base, not the registration reader endpoint. Function-body redirects
use the body's opening anchor; a substitution starts its own reader. The physical opening/body,
redirect-only and enclosing-stderr controls now match Bash. The canonical redirect
coordinate gap is accepted-main inherited and remains an explicit failure.
R1 still requires independent review, and full compatibility measurement is not
authorized. R2's independently cleared local status policy is unchanged.
`Context::diagnostic_line` exposes only the resolved command anchor within the
crate, with no lexical fallback or diagnostic-delivery policy.

Additional compound controls are bounded evidence, not proof of every printer
rule. Here-document scheduling, traps, aliases and interactive line reset are not
fully established. Native/WASI cancellation controls do not establish production
Waffle cancellation behavior.

## Provenance and controls

| Area | Classification | Source and changes |
| --- | --- | --- |
| Catalogue, wrapper dispatch and diagnostics | Original local adapters, no copied upstream implementation | Extends bash-web `c97110ea689cd055137ff8ffef215b6cf20853f6`, `shell/engine/src/commands.rs` and `interpreter.rs`; adds `interpreter/builtin_wrapper.rs` for options and line-labelled descriptor writes. Existing target bodies are reused unchanged. |

The location adapter is original code over the existing owned printer. Its
coordinate model follows GNU Bash 5.3.15 `parse.y`, `print_cmd.c`, `subst.c`,
`execute_cmd.c`, `make_cmd.c` and `builtins/evalstring.c`. The upstream source
identity, patched-source hashes and installed-binary captures are recorded in
`/work/reports/bash-web/hill-climb/builtin-wrapper/provenance-design-r1/`.
The conditional construction/execution source excerpts and prewritten predictions
are in the adjacent `conditional-provenance-design-r1/` report directory.
Fresh red/green observations and remaining differences are in
`conditional-repair-r4/`.
No additional upstream implementation was copied.

Native and WASI controls live in `tests/words/builtin_wrapper.rs` and the existing
command adapter unit tests. They cover shadowing, nested policy, caller flow,
assignment-looking operands, prefix restoration, diagnostics, iterative chains,
work exhaustion, cancellation and zero external access for rejected targets.
The bounded production-Waffle observations are preparation evidence, not a full
compatibility measurement or an accepted score change.
