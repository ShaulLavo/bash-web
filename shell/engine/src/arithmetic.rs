//! Scalar arithmetic adapted from Bashkit arithmetic.rs at 491c3281f668b76d64b15210b8f5d7bf97244be0.
//! The grammar, wrapping integer rules and operator semantics are upstream-derived.
//! Streaming lexing, async work admission and immediate durable scalar writes are
//! original adapters: no interpreter overlay, token vector, or blocking evaluator.
use crate::{
    exec::{ResultFuture, fault},
    executor::Cancel,
    expand::{self, Error, Work},
    state::{Binding, SharedState, State},
};
use futures::{
    FutureExt,
    future::{Either, ready},
};
use std::future::Future;
use std::rc::Rc;

// Admit the exact future frame before boxing it. A rejected admission returns
// an inline ready future, so even failure does not allocate an error frame.
pub(crate) fn admitted<'a, T: 'a, F: Future<Output = Result<T, Error>> + 'a>(
    work: &'a mut Work,
    build: impl FnOnce(&'a mut Work) -> F,
) -> ResultFuture<'a, T> {
    if let Err(error) = work.admit_storage(std::mem::size_of::<F>()) {
        return Either::Left(ready(Err(error)));
    }
    Either::Right(build(work).boxed_local())
}

const MAX_DEPTH: usize = 64;
const OPS: &[&str] = &[
    "<<=", ">>=", "**", "++", "--", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "+=", "-=",
    "*=", "/=", "%=", "&=", "^=", "|=", "+", "-", "*", "/", "%", "<", ">", "!", "~", "&", "^", "|",
    "?", ":", "=", ",",
];

#[derive(Clone, Copy, Debug, PartialEq)]
enum Token<'a> {
    Number(&'a str),
    Ident(&'a str),
    /// `name[subscript]`, which Bash reads as one operand token.
    Element(&'a str),
    Op(&'static str),
    Open,
    Close,
    Invalid,
    Unsupported,
    End,
}
struct Parser<'a> {
    source: &'a str,
    cursor: usize,
    current: Token<'a>,
    next: Token<'a>,
    cached: Option<Rc<[Token<'a>]>>,
    cached_index: usize,
}
impl<'a> Parser<'a> {
    async fn new(source: &'a str, work: &mut Work, cancel: &Cancel) -> Result<Self, Error> {
        let mut parser = Self {
            source,
            cursor: 0,
            current: Token::End,
            next: Token::End,
            cached: None,
            cached_index: 0,
        };
        parser.current = parser.lex(work, cancel).await?;
        parser.next = parser.lex(work, cancel).await?;
        invalid(Token::End, parser.current, parser.next, work)?;
        Ok(parser)
    }
    async fn lex(&mut self, work: &mut Work, cancel: &Cancel) -> Result<Token<'a>, Error> {
        let bytes = self.source.as_bytes();
        while self.cursor < bytes.len() {
            work.checkpoint(cancel).await?;
            if bytes[self.cursor].is_ascii_whitespace() {
                self.cursor += 1;
            } else if bytes[self.cursor..].starts_with(b"\\\n") {
                self.cursor += 2;
            } else {
                break;
            }
        }
        let start = self.cursor;
        let Some(&ch) = bytes.get(start) else {
            return Ok(Token::End);
        };
        if ch.is_ascii_alphanumeric() || ch == b'_' {
            let number = ch.is_ascii_digit();
            self.cursor += 1;
            while let Some(&ch) = bytes.get(self.cursor) {
                work.checkpoint(cancel).await?;
                if !(ch.is_ascii_alphanumeric()
                    || ch == b'_'
                    || number && matches!(ch, b'#' | b'@'))
                {
                    break;
                }
                self.cursor += 1;
            }
            let text = &self.source[start..self.cursor];
            if number {
                return Ok(Token::Number(text));
            }
            if bytes.get(self.cursor) != Some(&b'[') {
                return Ok(Token::Ident(text));
            }
            return self.element(start, work, cancel).await;
        }
        if !ch.is_ascii() {
            self.cursor += self.source[start..].chars().next().ok_or(2)?.len_utf8();
            return Ok(Token::Invalid);
        }
        self.cursor += 1;
        match ch {
            b'(' => Ok(Token::Open),
            b')' => Ok(Token::Close),
            b'`' => Ok(Token::Unsupported),
            _ => {
                for &op in OPS {
                    if self.source[start..].starts_with(op) {
                        self.cursor = start + op.len();
                        return Ok(Token::Op(op));
                    }
                }
                Ok(Token::Invalid)
            }
        }
    }
    /// Matches nested brackets up to the subscript's closing `]`, as Bash's
    /// expr_skipsubscript does. The cursor starts on the opening `[`.
    async fn element(
        &mut self,
        start: usize,
        work: &mut Work,
        cancel: &Cancel,
    ) -> Result<Token<'a>, Error> {
        let bytes = self.source.as_bytes();
        let mut depth = 0usize;
        while let Some(&byte) = bytes.get(self.cursor) {
            work.checkpoint(cancel).await?;
            self.cursor += 1;
            match byte {
                b'[' => depth += 1,
                b']' => depth -= 1,
                _ => continue,
            }
            if depth == 0 {
                return Ok(Token::Element(&self.source[start..self.cursor]));
            }
        }
        fault("bad array subscript", work)
    }
    async fn advance(&mut self, work: &mut Work, cancel: &Cancel) -> Result<(), Error> {
        if let Some(tokens) = &self.cached {
            self.current = self.next;
            self.cached_index = self.cached_index.saturating_add(1);
            self.next = tokens
                .get(self.cached_index.saturating_add(1))
                .copied()
                .unwrap_or(Token::End);
            return Ok(());
        }
        let previous = self.current;
        self.current = self.next;
        self.next = self.lex(work, cancel).await?;
        invalid(previous, self.current, self.next, work)
    }
}

/// Bash rejects a character that starts no token as soon as it reads it as
/// the current token, so a postfix write before it lands and enclosing
/// operators do not. Reading a variable also peeks at the token after it.
fn invalid(
    previous: Token<'_>,
    current: Token<'_>,
    next: Token<'_>,
    work: &mut Work,
) -> Result<(), Error> {
    let peeked = matches!(current, Token::Ident(_) | Token::Element(_)) && next == Token::Invalid;
    if current != Token::Invalid && !peeked {
        return Ok(());
    }
    let operand = peeked
        || matches!(
            previous,
            Token::Number(_) | Token::Ident(_) | Token::Element(_) | Token::Close
        );
    fault(
        if operand {
            "syntax error: invalid arithmetic operator"
        } else {
            "syntax error: operand expected"
        },
        work,
    )
}

pub(crate) struct Program<'a> {
    source: &'a str,
    tokens: Rc<[Token<'a>]>,
}

impl<'a> Program<'a> {
    pub(crate) fn is_static(source: &str) -> bool {
        !source.contains(['$', '"', '\\', '`'])
    }

    pub(crate) fn retained_bytes(source: &str) -> usize {
        source
            .len()
            .saturating_add(1)
            .saturating_mul(std::mem::size_of::<Token<'static>>())
            .saturating_add(std::mem::size_of::<Self>())
    }

    pub(crate) async fn compile(
        source: &'a str,
        work: &mut Work,
        cancel: &Cancel,
    ) -> Result<Self, Error> {
        let mut lexer = Parser {
            source,
            cursor: 0,
            current: Token::End,
            next: Token::End,
            cached: None,
            cached_index: 0,
        };
        let mut tokens = Vec::new();
        let mut previous = Token::End;
        loop {
            let token = lexer.lex(work, cancel).await?;
            invalid(previous, token, Token::End, work)?;
            previous = token;
            tokens.push(token);
            if token == Token::End {
                break;
            }
        }
        Ok(Self {
            source,
            tokens: Rc::from(tokens),
        })
    }

    fn parser(&self) -> Parser<'a> {
        let current = self.tokens.first().copied().unwrap_or(Token::End);
        let next = self.tokens.get(1).copied().unwrap_or(Token::End);
        Parser {
            source: self.source,
            cursor: 0,
            current,
            next,
            cached: Some(self.tokens.clone()),
            cached_index: 0,
        }
    }
}

pub(crate) fn evaluate<'a>(
    source: &'a str,
    state: &'a SharedState,
    cancel: &'a Cancel,
    max: usize,
    work: &'a mut Work,
) -> ResultFuture<'a, i64> {
    admitted(work, move |work| async move {
        work.enter_arithmetic()?;
        let result = async {
            work.checkpoint(cancel).await?;
            if source.len() > max {
                return Err(2.into());
            }
            let expanded;
            let source = if source.contains(['$', '"', '\\', '`']) {
                expanded = expand::arithmetic_text(source, state, cancel, max, work).await?;
                expanded.as_str()
            } else {
                source
            };
            expression(source, state, cancel, max, work, 0).await
        }
        .await;
        work.leave_arithmetic();
        result
    })
}

pub(crate) fn evaluate_program<'a>(
    program: &'a Program<'a>,
    state: &'a SharedState,
    cancel: &'a Cancel,
    max: usize,
    work: &'a mut Work,
) -> ResultFuture<'a, i64> {
    admitted(work, move |work| async move {
        work.enter_arithmetic()?;
        let result = async {
            work.checkpoint(cancel).await?;
            if program.source.len() > max {
                return Err(2.into());
            }
            let mut parser = program.parser();
            if parser.current == Token::End {
                return Ok(0);
            }
            let result = parse(&mut parser, (0, true), state, cancel, max, work, 1).await?;
            if parser.current == Token::Unsupported {
                return Err(2.into());
            }
            if parser.current != Token::End {
                return fault("syntax error in expression", work);
            }
            Ok(result)
        }
        .await;
        work.leave_arithmetic();
        result
    })
}

/// let arguments have already undergone shell expansion as ordinary words.
/// Re-expanding their literal dollar or quote text would execute it twice.
pub(crate) async fn evaluate_literal(
    source: &str,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
) -> Result<i64, Error> {
    expression(source, state, cancel, max, work, 0).await
}

fn expression<'a>(
    source: &'a str,
    state: &'a SharedState,
    cancel: &'a Cancel,
    max: usize,
    work: &'a mut Work,
    depth: usize,
) -> ResultFuture<'a, i64> {
    admitted(work, move |work| async move {
        if depth >= MAX_DEPTH {
            return Err(2.into());
        }
        if source.len() > max {
            return Err(2.into());
        }
        let mut parser = Parser::new(source, work, cancel).await?;
        if parser.current == Token::End {
            return Ok(0);
        }
        let result = parse(&mut parser, (0, true), state, cancel, max, work, depth + 1).await?;
        if parser.current == Token::Unsupported {
            return Err(2.into());
        }
        if parser.current != Token::End {
            return fault("syntax error in expression", work);
        }
        Ok(result)
    })
}

fn assignment(op: &str) -> bool {
    matches!(
        op,
        "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "<<=" | ">>=" | "&=" | "^=" | "|="
    )
}
fn precedence(op: &str) -> Option<u8> {
    Some(match op {
        "," => 0,
        "=" | "+=" | "-=" | "*=" | "/=" | "%=" | "<<=" | ">>=" | "&=" | "^=" | "|=" => 1,
        "?" => 2,
        "||" => 3,
        "&&" => 4,
        "|" => 5,
        "^" => 6,
        "&" => 7,
        "==" | "!=" => 8,
        "<" | ">" | "<=" | ">=" => 9,
        "<<" | ">>" => 10,
        "+" | "-" | "++" | "--" => 11,
        "*" | "/" | "%" => 12,
        "**" => 13,
        _ => return None,
    })
}

fn parse<'a, 's: 'a>(
    p: &'a mut Parser<'s>,
    mode: (u8, bool),
    state: &'a SharedState,
    cancel: &'a Cancel,
    max: usize,
    work: &'a mut Work,
    depth: usize,
) -> ResultFuture<'a, i64> {
    let (min, active) = mode;
    admitted(work, move |work| async move {
        if depth >= MAX_DEPTH {
            return Err(2.into());
        }
        work.checkpoint(cancel).await?;
        // Capture compound-assignment's old value before the RHS mutates it.
        // Plain '=' never recursively evaluates its unused old value.
        let mut value = if min <= 1
            && let Some(operand) = Operand::of(p.current)
            && let Token::Op(op) = p.next
            && assignment(op)
        {
            p.advance(work, cancel).await?;
            p.advance(work, cancel).await?;
            // Bash reads a compound target, resolving its subscript, before the
            // right side. Plain '=' resolves its subscript after the right side.
            let target = if op == "=" {
                None
            } else {
                Some(slot(operand, true, active, state, cancel, max, work).await?)
            };
            let old = if let Some(target) = target {
                fetch(target, state, cancel, max, work, depth + 1).await?
            } else {
                0
            };
            let rhs = parse(p, (1, active), state, cancel, max, work, depth + 1).await?;
            let target = if let Some(target) = target {
                target
            } else {
                slot(operand, false, active, state, cancel, max, work).await?
            };
            let result = if op == "=" {
                rhs
            } else {
                binary(&op[..op.len() - 1], old, rhs, active, work)?
            };
            put(target, result, state, cancel, max, work).await?;
            result
        } else {
            unary(p, active, state, cancel, max, work, depth + 1).await?
        };
        loop {
            work.checkpoint(cancel).await?;
            let Token::Op(mut op) = p.current else {
                break;
            };
            let Some(prec) = precedence(op) else {
                break;
            };
            if prec < min {
                break;
            }
            if assignment(op) {
                return fault("attempted assignment to non-variable", work);
            }
            if op == "?" {
                p.advance(work, cancel).await?;
                let yes = parse(
                    p,
                    (0, active && value != 0),
                    state,
                    cancel,
                    max,
                    work,
                    depth + 1,
                )
                .await?;
                if p.current != Token::Op(":") {
                    return fault("`:' expected for conditional expression", work);
                }
                p.advance(work, cancel).await?;
                let no = parse(
                    p,
                    (2, active && value == 0),
                    state,
                    cancel,
                    max,
                    work,
                    depth + 1,
                )
                .await?;
                value = if value != 0 { yes } else { no };
                continue;
            }
            // On a non-lvalue, 5++1 and 5--1 mean binary sign + unary sign.
            if matches!(op, "++" | "--") {
                op = if op == "++" { "+" } else { "-" };
                p.current = Token::Op(op);
            } else {
                p.advance(work, cancel).await?;
            }
            let rhs_active = active && !(op == "&&" && value == 0 || op == "||" && value != 0);
            let rhs = parse(
                p,
                (if op == "**" { prec } else { prec + 1 }, rhs_active),
                state,
                cancel,
                max,
                work,
                depth + 1,
            )
            .await?;
            value = binary(op, value, rhs, active, work)?;
        }
        Ok(value)
    })
}

fn unary<'a, 's: 'a>(
    p: &'a mut Parser<'s>,
    active: bool,
    state: &'a SharedState,
    cancel: &'a Cancel,
    max: usize,
    work: &'a mut Work,
    depth: usize,
) -> ResultFuture<'a, i64> {
    admitted(work, move |work| async move {
        if depth >= MAX_DEPTH {
            return Err(2.into());
        }
        work.checkpoint(cancel).await?;
        if let Token::Op(op @ ("++" | "--")) = p.current {
            if let Some(operand) = Operand::of(p.next) {
                p.advance(work, cancel).await?;
                let target = slot(operand, true, active, state, cancel, max, work).await?;
                let old = fetch(target, state, cancel, max, work, depth + 1).await?;
                let value = if op == "++" {
                    old.wrapping_add(1)
                } else {
                    old.wrapping_sub(1)
                };
                put(target, value, state, cancel, max, work).await?;
                p.advance(work, cancel).await?;
                return Ok(value);
            }
            // Two unary signs when there is no identifier after the token.
            p.current = Token::Op(if op == "++" { "+" } else { "-" });
            let value = unary(p, active, state, cancel, max, work, depth + 1).await?;
            return Ok(if op == "--" {
                value.wrapping_neg()
            } else {
                value
            });
        }
        if let Token::Op(op @ ("+" | "-" | "!" | "~")) = p.current {
            p.advance(work, cancel).await?;
            let value = unary(p, active, state, cancel, max, work, depth + 1).await?;
            return Ok(match op {
                "-" => value.wrapping_neg(),
                "!" => i64::from(value == 0),
                "~" => !value,
                _ => value,
            });
        }
        // A postfix write lands before the token after it is read.
        if let Some(operand) = Operand::of(p.current) {
            let target = slot(operand, true, active, state, cancel, max, work).await?;
            let value = fetch(target, state, cancel, max, work, depth + 1).await?;
            if let Token::Op(op @ ("++" | "--")) = p.next {
                p.advance(work, cancel).await?;
                let next = if op == "++" {
                    value.wrapping_add(1)
                } else {
                    value.wrapping_sub(1)
                };
                put(target, next, state, cancel, max, work).await?;
            }
            p.advance(work, cancel).await?;
            return Ok(value);
        }
        match p.current {
            Token::Number(text) => {
                let value = number(text, work, cancel).await?;
                p.advance(work, cancel).await?;
                Ok(value)
            }
            Token::Open => {
                p.advance(work, cancel).await?;
                let value = parse(p, (0, active), state, cancel, max, work, depth + 1).await?;
                if p.current != Token::Close {
                    return fault("missing `)'", work);
                }
                p.advance(work, cancel).await?;
                Ok(value)
            }
            Token::Unsupported => Err(2.into()),
            _ => fault("syntax error: operand expected", work),
        }
    })
}

/// A variable operand: a scalar name or one `name[subscript]` token.
#[derive(Clone, Copy)]
struct Operand<'a> {
    text: &'a str,
    name: &'a str,
    subscript: Option<&'a str>,
}
impl<'a> Operand<'a> {
    fn of(token: Token<'a>) -> Option<Self> {
        match token {
            Token::Ident(name) => Some(Self {
                text: name,
                name,
                subscript: None,
            }),
            Token::Element(text) => {
                let (name, rest) = text.split_once('[')?;
                Some(Self {
                    text,
                    name,
                    subscript: Some(rest.strip_suffix(']')?),
                })
            }
            _ => None,
        }
    }
}

/// Where an operand reads and writes once its subscript is evaluated.
#[derive(Clone, Copy)]
enum Slot<'a> {
    /// Unevaluated branches neither read, write nor evaluate subscripts.
    Skipped,
    Scalar(&'a str),
    Element(&'a str, i64),
    /// A subscript Bash reports by this name; the element reads as 0.
    Rejected(&'a str),
}

/// Resolves an operand like Bash's expr_streval and get_array_value. Under
/// nounset a read of a missing array fails before its subscript is evaluated.
/// A failing subscript discards the command, even inside `((` or let.
async fn slot<'a>(
    operand: Operand<'a>,
    read: bool,
    active: bool,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
) -> Result<Slot<'a>, Error> {
    let name = operand.name;
    let Some(subscript) = operand.subscript.filter(|_| active) else {
        return Ok(if active {
            Slot::Scalar(name)
        } else {
            Slot::Skipped
        });
    };
    State::admit_scalar_access(state, name, cancel, work).await?;
    if read && unbound_array(name, &state.borrow()) {
        work.admit_storage(name.len().saturating_add(128))?;
        return Err(Error::Unbound {
            name: name.to_owned(),
            line: None,
        });
    }
    if matches!(subscript, "" | "@" | "*") {
        return Ok(Slot::Rejected(operand.text));
    }
    let index = evaluate(subscript, state, cancel, max, work)
        .await
        .map_err(Error::in_expansion)?;
    if index >= 0 {
        return Ok(Slot::Element(name, index));
    }
    let resolved = negative_index(name, index, &state.borrow());
    Ok(resolved.map_or(Slot::Rejected(name), |index| Slot::Element(name, index)))
}

fn indexed(name: &str, state: &State) -> bool {
    matches!(state.binding(name), Some(Binding::Indexed(_)))
}

fn unbound_array(name: &str, state: &State) -> bool {
    state.nounset && name != "PIPESTATUS" && state.binding(name).is_none()
}

/// Negative subscripts count back from an indexed array's last element.
/// Bash rejects them for scalars and for counts reaching before the start.
fn negative_index(name: &str, index: i64, state: &State) -> Option<i64> {
    if name == "PIPESTATUS" {
        let count = i64::try_from(state.pipeline_status().len()).ok()?;
        return count.checked_add(index).filter(|index| *index >= 0);
    }
    let binding = state.binding(name)?;
    match binding {
        Binding::Indexed(_) => binding.resolve_index(index),
        Binding::Scalar(_) => None,
    }
}

async fn fetch(
    slot: Slot<'_>,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
    depth: usize,
) -> Result<i64, Error> {
    match slot {
        Slot::Skipped => Ok(0),
        Slot::Rejected(name) => {
            work.diagnose(name, "bad array subscript", cancel).await?;
            Ok(0)
        }
        Slot::Scalar(name) => read(name, true, state, cancel, max, work, depth).await,
        Slot::Element(name, index) => {
            read_element(name, index, state, cancel, max, work, depth).await
        }
    }
}

async fn put(
    slot: Slot<'_>,
    value: i64,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
) -> Result<(), Error> {
    match slot {
        Slot::Skipped => Ok(()),
        Slot::Scalar(name) => store(name, value, true, state, cancel, max, work).await,
        // An indexed array's element 0 is its scalar value, so the durable
        // scalar write covers it exactly.
        Slot::Element(name, 0) if indexed(name, &state.borrow()) => {
            store(name, value, true, state, cancel, max, work).await
        }
        // Other element writes wait for a durable State operation that keeps
        // prefix frames, locals, readonly and the assignment journal consistent.
        Slot::Element(..) | Slot::Rejected(_) => Err(2.into()),
    }
}

/// An element's text is itself an expression, guarded against recursion per
/// resolved element. Missing and empty elements read as 0 without evaluation.
async fn read_element(
    name: &str,
    index: i64,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
    depth: usize,
) -> Result<i64, Error> {
    let value = {
        let s = state.borrow();
        if name == "PIPESTATUS" {
            work.admit_storage(20)?;
            usize::try_from(index)
                .ok()
                .and_then(|index| s.pipeline_status().get(index))
                .map(i32::to_string)
                .unwrap_or_default()
        } else {
            let value = s.array_element(name, index).unwrap_or("");
            if value.len() > max {
                return Err(2.into());
            }
            work.admit_storage(value.len())?;
            value.to_owned()
        }
    };
    if value.is_empty() {
        return Ok(0);
    }
    let key_bytes = name.len().saturating_add(22);
    work.admit_storage(key_bytes)?;
    let key = format!("{name}[{index}]");
    let entered = work.enter_scalar_arithmetic(&key, cancel).await;
    drop(key);
    work.release_storage(key_bytes);
    entered?;
    let result = expression(&value, state, cancel, max, work, depth).await;
    work.leave_scalar_arithmetic();
    result
}

async fn read(
    name: &str,
    active: bool,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
    depth: usize,
) -> Result<i64, Error> {
    if !active {
        return Ok(0);
    }
    State::admit_scalar_access(state, name, cancel, work).await?;
    let value = {
        let s = state.borrow();
        if s.dynamic_parameter(name) {
            work.admit_storage(State::DYNAMIC_PARAMETER_BYTES)?;
            s.parameter(name).into_owned()
        } else {
            let value = s.scalar_parameter(name).unwrap_or("");
            if value.len() > max {
                return Err(2.into());
            }
            work.admit_storage(value.len())?;
            value.to_owned()
        }
    };
    work.enter_scalar_arithmetic(name, cancel).await?;
    let result = expression(&value, state, cancel, max, work, depth).await;
    work.leave_scalar_arithmetic();
    result
}
async fn store(
    name: &str,
    value: i64,
    active: bool,
    state: &SharedState,
    cancel: &Cancel,
    max: usize,
    work: &mut Work,
) -> Result<(), Error> {
    if !active {
        return Ok(());
    }
    let digits = if value == 0 {
        1
    } else {
        value.unsigned_abs().ilog10() as usize + 1
    } + usize::from(value < 0);
    if name.len() > max || digits > max {
        return Err(2.into());
    }
    State::admit_assignment(state, name, digits, cancel, work).await?;
    // State insertion and an active prefix frame may both retain the value.
    work.admit_storage(name.len().saturating_mul(2).saturating_add(80 + 128))?;
    let text = value.to_string();
    let mut state = state.borrow_mut();
    let changed = state.scalar_parameter(name) != Some(text.as_str());
    if state.assign_parameter(name.to_owned(), text).is_err() {
        work.admit_storage(name.len().saturating_mul(2).saturating_add(160))?;
        return Err(Error::Readonly {
            name: name.to_owned(),
            line: None,
            expansion: false,
        });
    }
    work.arithmetic_writes = work.arithmetic_writes.wrapping_add(u64::from(changed));
    Ok(())
}

async fn number(text: &str, work: &mut Work, cancel: &Cancel) -> Result<i64, Error> {
    let (base, digits) =
        if let Some(digits) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
            (16, digits)
        } else if let Some((prefix, digits)) = text.split_once('#') {
            if prefix.starts_with('0') {
                return fault("invalid number", work);
            }
            let mut base = 0u32;
            for byte in prefix.bytes() {
                work.checkpoint(cancel).await?;
                if !byte.is_ascii_digit() {
                    return fault("invalid arithmetic base", work);
                }
                base = base
                    .saturating_mul(10)
                    .saturating_add(u32::from(byte - b'0'));
            }
            if !(2..=64).contains(&base) {
                return fault("invalid arithmetic base", work);
            }
            (base, digits)
        } else if text.len() > 1 && text.starts_with('0') {
            (8, &text[1..])
        } else {
            (10, text)
        };
    if digits.is_empty() {
        return if base == 16 && !text.contains('#') {
            Ok(0)
        } else {
            fault("invalid integer constant", work)
        };
    }
    let mut value = 0i64;
    for byte in digits.bytes() {
        work.checkpoint(cancel).await?;
        let digit = match byte {
            b'0'..=b'9' => u32::from(byte - b'0'),
            b'a'..=b'z' => u32::from(byte - b'a') + 10,
            b'A'..=b'Z' => u32::from(byte - b'A') + if base > 36 { 36 } else { 10 },
            b'@' => 62,
            b'_' => 63,
            _ => return fault("invalid number", work),
        };
        if digit >= base {
            return fault("value too great for base", work);
        }
        value = value
            .wrapping_mul(i64::from(base))
            .wrapping_add(i64::from(digit));
    }
    Ok(value)
}
fn binary(op: &str, left: i64, right: i64, active: bool, work: &mut Work) -> Result<i64, Error> {
    Ok(match op {
        "+" => left.wrapping_add(right),
        "-" => left.wrapping_sub(right),
        "*" => left.wrapping_mul(right),
        "/" | "%" => {
            if right == 0 {
                if !active {
                    return Ok(0);
                }
                return fault("division by 0", work);
            }
            if op == "/" {
                left.wrapping_div(right)
            } else {
                left.wrapping_rem(right)
            }
        }
        "**" => {
            if right < 0 {
                if !active {
                    return Ok(0);
                }
                return fault("exponent less than 0", work);
            }
            let mut exponent = right as u64;
            let mut base = left;
            let mut result = 1i64;
            // At most 63 iterations, independent of exponent magnitude.
            while exponent != 0 {
                if exponent & 1 != 0 {
                    result = result.wrapping_mul(base);
                }
                base = base.wrapping_mul(base);
                exponent >>= 1;
            }
            result
        }
        "<<" => left.wrapping_shl((right & 63) as u32),
        ">>" => left.wrapping_shr((right & 63) as u32),
        "<" => i64::from(left < right),
        ">" => i64::from(left > right),
        "<=" => i64::from(left <= right),
        ">=" => i64::from(left >= right),
        "==" => i64::from(left == right),
        "!=" => i64::from(left != right),
        "&" => left & right,
        "^" => left ^ right,
        "|" => left | right,
        "&&" => i64::from(left != 0 && right != 0),
        "||" => i64::from(left != 0 || right != 0),
        "," => right,
        _ => return fault("syntax error in expression", work),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{executor::Executor, state::State};

    fn finish<T: Clone + 'static>(ex: &Executor, job: crate::executor::JoinHandle<T>) -> T {
        for _ in 0..100_000 {
            if job.is_finished() {
                return job.now_or_never().unwrap();
            }
            ex.drive(64);
        }
        panic!("arithmetic exceeded bounded executor turns");
    }

    #[test]
    fn completed_feature_futures_keep_their_exact_cumulative_storage_charge() {
        let bytes = std::mem::size_of::<futures::future::Ready<Result<usize, Error>>>();
        let mut work = Work::new(1, bytes * 2, 1);
        for expected in [bytes, 0] {
            let frame = admitted(&mut work, |_| ready(Ok(7usize)));
            assert!(matches!(frame.now_or_never(), Some(Ok(7))));
            assert_eq!(work.storage_left(), expected);
        }
        assert!(matches!(
            admitted(&mut work, |_| ready(Ok(7usize))),
            Either::Left(_)
        ));
        assert_eq!(work.storage_left(), 0);
    }

    #[test]
    fn future_frame_and_scalar_snapshot_storage_are_admitted_before_growth() {
        let ex = Executor::new();
        let job = ex.spawn(async {
            let state = State::default().shared();
            state
                .borrow_mut()
                .assign_parameter("x".into(), "7".repeat(1000))
                .unwrap();
            let cancel = Cancel::new();
            let mut empty = Work::new(100_000, 0, 1);
            assert!(matches!(
                evaluate("1", &state, &cancel, 4096, &mut empty).await,
                Err(Error::Status(2))
            ));
            let mut bounded = Work::new(100_000, 1_000_000, 1);
            assert!(matches!(
                evaluate("x", &state, &cancel, 999, &mut bounded).await,
                Err(Error::Status(2))
            ));
            assert_eq!(state.borrow().bindings()["x"].len(), 1000);
            let mut fuel = Work::new(1, 1_000_000, 1);
            assert!(matches!(
                evaluate("1+2", &state, &cancel, 4096, &mut fuel).await,
                Err(Error::Status(2))
            ));
        });
        finish(&ex, job);
    }

    #[test]
    fn loops_yield_and_cancel_without_rolling_back_completed_writes() {
        let ex = Executor::new();
        let state = State::default().shared();
        let observed = state.clone();
        let cancel = Cancel::new();
        let token = cancel.clone();
        let job = ex.spawn(async move {
            let source = format!("x=9,{}1", "1+".repeat(10_000));
            let mut work = Work::new(1_000_000, 64 * 1024 * 1024, 1);
            match evaluate(&source, &state, &token, 100_000, &mut work).await {
                Err(Error::Status(code)) => code,
                _ => 0,
            }
        });
        for _ in 0..100 {
            ex.drive(1);
            if observed.borrow().bindings().contains_key("x") {
                break;
            }
        }
        assert_eq!(
            observed
                .borrow()
                .bindings()
                .get("x")
                .map(|value| value.as_str()),
            Some("9")
        );
        assert!(
            !job.is_finished(),
            "large arithmetic must yield before finishing"
        );
        cancel.cancel();
        assert_eq!(finish(&ex, job), 130);
        assert_eq!(observed.borrow().bindings()["x"], "9");
    }

    #[test]
    fn recursive_cycles_are_domain_errors_but_parser_depth_is_resource_failure() {
        let ex = Executor::new();
        let job = ex.spawn(async {
            let state = State::default().shared();
            state
                .borrow_mut()
                .assign_parameter("x".into(), "y".into())
                .unwrap();
            state
                .borrow_mut()
                .assign_parameter("y".into(), "x".into())
                .unwrap();
            let cancel = Cancel::new();
            let mut work = Work::new(1_000_000, 1_000_000, 1);
            assert!(matches!(
                evaluate("x", &state, &cancel, 4096, &mut work).await,
                Err(Error::Arithmetic { .. })
            ));
            let mut work = Work::new(1_000_000, 1_000_000, 1);
            let source = format!("{}1{}", "(".repeat(100), ")".repeat(100));
            assert!(matches!(
                evaluate(&source, &state, &cancel, 4096, &mut work).await,
                Err(Error::Status(2))
            ));
        });
        finish(&ex, job);
    }
}
