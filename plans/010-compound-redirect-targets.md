# Plan: Bash errors for compound redirection targets and unclosed `((`

Status: **Idea** (follow-up dropped from PR #323, 2026-12-03).

PR #323 builds every redirection of simple commands and compound-command suffixes through one `RedirectOperator` table and `parse_simple_redirect`. It first also aligned the suffix, the unclosed `((` and the `<<>(` delimiter errors with GNU Bash 5.3. A differential gate against `bash -n` found inputs the previous parser matched and the aligned parser did not, so those parts kept the previous parser's statuses. This note records what was dropped and why it failed.

## Dropped alignments

1. **Missing or unparsable compound targets.** `{ :; } >`, `( : ) >>`, `while :; do :; done <` and the other lenient suffix operators still parse; Bash reports `syntax error near unexpected token`. `TargetErrors::in_compound_suffix` in `shell/parser/src/parser/mod.rs` keeps the old split: `<>`, `N<>`, `N<<<`, `{name}` forms and here-documents fail, everything else drops a target that fails. Making every suffix target strict broke inputs Bash accepts because it never parses that text as a redirection target, or parses it differently:
   - here-document bodies and backtick bodies (`` echo `cat <({ :; } >)` ``, `cat <<EOF\nx=$({ :; } >`), which this parser reads as code inside a lazily parsed substitution;
   - a `<(` body holding a `case` arm whose here-document ends in `;;` (`{ :; } > <(case x in x) cat <<EOF\nx\nEOF;; esac)`);
   - `<<>(x)` here-document delimiters, which the parser does not support (`{ :; } > <(cat <<>(x))`).
2. **End of input inside `((` and `for ((`.** The parser keeps `unexpected end of input in arithmetic command` / `in for loop` (status 2) and does not parse the command bodies inside the unclosed text. Bash names the innermost open delimiter and, for `(( $(echo ;;`, exits 127 after parsing the `$(` body. The aligned version misclassified here-document bodies inside those `$(` bodies (`(( $(cat <<EOF\n$(echo ;;\nEOF\n`, Bash 2, aligned 127) and backticks inside a `<(` target (`` { :; } > <( for (( `a\n) ``, Bash 2, aligned 127).

3. **A `<(`/`>(` here-document delimiter at the end of input.** `cat <<>(` keeps `expected delimiter after <<`; Bash reports `unexpected EOF while looking for matching `)'`, and `cat <<>(echo <` exits 127 in Bash. Naming the open delimiter changed whether the unclosed `<(` was still the current token, and the previous parser's status for `{ :; } < <(cat <<>(` (2, as in Bash) depends on reading that token again as a new command after the suffix drops it.

## What a fix needs

- Parse here-document bodies and backtick bodies the way Bash does before deciding a nested substitution's status, so the strict path never sees text Bash treats as data.
- Support `<<>(word)` and `<<<(word)` delimiters, or reject them the way Bash does.
- Rerun the PR #323 differential gate: 31 wrappers (substitutions, process substitutions, `((`, `for ((`, here-documents, compound suffixes) nested two deep around 28 commands, every prefix cut at a token boundary, plus the parser corpus prefixes, each checked with `bash -n -c` and both parser builds. Accept zero inputs where the previous parser matched Bash and the new one does not.
