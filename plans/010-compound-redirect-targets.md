# Plan: Bash statuses for malformed redirection targets and unclosed `((`

Status: **Idea** (follow-up dropped from PR #323, 2026-12-03).

PR #323 builds every redirection of simple commands and compound-command suffixes through one `RedirectOperator` table and `parse_simple_redirect`. It is status-neutral against the previous parser on every redirection-target error path: it changes the text of some errors, never which classifier runs or which error kind (`Parse`, status 2; `ShellWord`, status 127) comes out. Earlier heads of the PR also aligned statuses with GNU Bash 5.3. Differential gates against `bash -n` found inputs the previous parser matched and the aligned parser did not, so those parts were reverted. This note records them.

## Dropped alignments

1. **Missing or unparsable compound targets.** `{ :; } >`, `( : ) >>`, `while :; do :; done <` and the other lenient suffix operators still parse; Bash reports `syntax error near unexpected token`. `TargetErrors::in_compound_suffix` in `shell/parser/src/parser/mod.rs` keeps the old split: `<>`, `N<>`, `N<<<`, `{name}` forms and here-documents fail, everything else drops a target that fails. Making every suffix target strict broke inputs Bash accepts because it never parses that text as a redirection target, or parses it differently:
   - here-document bodies and backtick bodies (`` echo `cat <({ :; } >)` ``, `cat <<EOF\nx=$({ :; } >`), which this parser reads as code inside a lazily parsed substitution;
   - a `<(` body holding a `case` arm whose here-document ends in `;;` (`{ :; } > <(case x in x) cat <<EOF\nx\nEOF;; esac)`);
   - `<<>(x)` here-document delimiters, which the parser does not support (`{ :; } > <(cat <<>(x))`).
2. **Unterminated target words.** A target that is an unterminated substitution reports `expected word` (status 2) without parsing the open body, as before; Bash parses the body first and exits 127 on a syntax error in it (`echo &>> $(echo ;;`). Classifying the body there broke here-document text inside the body (`echo > $(cat <<EOF\n$(echo ;;\nEOF\n`, Bash 2, aligned 127) and `{fd}&>>` targets, which Bash rejects at `{fd}` (`{ :; } {fd}&>> $(echo ;;`, Bash 2, aligned 127). Only the message changed: an unterminated quote, backtick, `${` or substitution in a target now names the delimiter still open, as Bash does.
3. **End of input inside `((` and `for ((`.** The parser keeps `unexpected end of input in arithmetic command` / `in for loop` (status 2) and does not parse the command bodies inside the unclosed text. Bash names the innermost open delimiter and, for `(( $(echo ;;`, exits 127 after parsing the `$(` body. The aligned version misclassified here-document bodies inside those `$(` bodies (`(( $(cat <<EOF\n$(echo ;;\nEOF\n`, Bash 2, aligned 127) and backticks inside a `<(` target (`` { :; } > <( for (( `a\n) ``, Bash 2, aligned 127).
4. **A `<(`/`>(` here-document delimiter at the end of input.** `cat <<>(` keeps `expected delimiter after <<`; Bash reports `unexpected EOF while looking for matching `)'`, and `cat <<>(echo <` exits 127 in Bash. The previous parser's status for `{ :; } < <(cat <<>(` (2, as in Bash) depends on reading the unclosed `<(` again as a new command after the suffix drops it.
5. **An open substitution body that ends inside a construct.** The classifier returns no error for it, as before, and the caller reports the end of input. Returning the nested end-of-input error directly changed whether an unclosed `<(` stayed the current token, which a dropped compound target then read again (`x=$({ :; } < <(` + backtick, Bash 2, aligned 127 in the engine reader).

## What a fix needs

- Parse here-document bodies and backtick bodies the way Bash does before deciding a nested substitution's status, so the strict path never sees text Bash treats as data.
- Support `<<>(word)` and `<<<(word)` delimiters, or reject them the way Bash does.
- Stop reading a dropped target's token again as the next command.
- Rerun the PR #323 differential gate and accept zero inputs where the previous parser matched Bash and the new one does not. Its sets:
  - a redirect matrix: 28 operators (plain, `N`-prefixed and `{fd}` forms) in 16 contexts (simple command, compound suffixes, `$( )`, `${ }`, `$(( ))`, `<( )`, here-document, `((`, `for ((`, backticks) with 26 malformed targets (unterminated substitutions holding invalid commands, here-document bodies, quotes, backticks, `${`, `$((`, `<(`);
  - 31 wrappers (substitutions, process substitutions, `((`, `for ((`, here-documents, compound suffixes) nested two deep around 28 commands;
  - the parser corpus and its changed prefixes.

  Every script is cut at every token boundary and checked with `bash -n -c` and both parser builds, through `Parser::parse` and the engine's strict read-unit reader.
