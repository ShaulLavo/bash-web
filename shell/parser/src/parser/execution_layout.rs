use super::{
    Assignment, AssignmentValue, Command, CommandList, CompoundCommand, IfCommand, Parser, Word,
};
use crate::error::Result;
use std::collections::HashMap;

pub(super) fn word_width(word: &Word) -> usize {
    word.canonical_newlines.unwrap_or_else(|| {
        word.raw
            .as_deref()
            .map_or(0, |raw| raw.bytes().filter(|byte| *byte == b'\n').count())
    })
}

pub(super) fn assignment_width(assignment: &Assignment) -> usize {
    let value = match &assignment.value {
        AssignmentValue::Scalar(word) => word_width(word),
        AssignmentValue::Array(words) => words.iter().map(word_width).sum(),
    };
    value.saturating_add(assignment.index.as_deref().map_or(0, |index| {
        index.bytes().filter(|byte| *byte == b'\n').count()
    }))
}

pub(super) fn annotate(parser: &Parser<'_>, commands: &mut [Command]) -> Result<usize> {
    let (width, positions) = super::print_cmd::execution_layout(
        commands,
        &parser.fuel,
        parser.max_fuel,
        parser.execution_budget.as_ref(),
    )?;
    parser.tick_units(
        positions
            .len()
            .saturating_mul(std::mem::size_of::<(usize, usize)>()),
    )?;
    let positions: HashMap<_, _> = positions.into_iter().collect();
    for command in commands {
        annotate_command(parser, command, &positions)?;
    }
    Ok(width)
}

fn annotate_slice(
    parser: &Parser<'_>,
    commands: &mut [Command],
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    for command in commands {
        annotate_command(parser, command, positions)?;
    }
    Ok(())
}

#[inline(never)]
fn annotate_command(
    parser: &Parser<'_>,
    command: &mut Command,
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    parser.tick()?;
    match command {
        Command::Simple(simple) => {
            simple.execution_local_line = positions.get(&simple.span.start.offset).copied()
        }
        Command::Pipeline(pipeline) => annotate_slice(parser, &mut pipeline.commands, positions)?,
        Command::List(list) => annotate_list(parser, list, positions)?,
        Command::Function(function) => annotate_command(parser, &mut function.body, positions)?,
        Command::Compound(compound, _, location) => {
            location.local_line = positions.get(&location.source_offset).copied();
            annotate_compound(parser, compound, positions)?;
        }
    }
    Ok(())
}

#[inline(never)]
fn annotate_compound(
    parser: &Parser<'_>,
    compound: &mut CompoundCommand,
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    match compound {
        CompoundCommand::If(command) => annotate_if(parser, command, positions)?,
        CompoundCommand::For(command) => annotate_slice(parser, &mut command.body, positions)?,
        CompoundCommand::ArithmeticFor(command) => {
            annotate_slice(parser, &mut command.body, positions)?
        }
        CompoundCommand::Select(command) => annotate_slice(parser, &mut command.body, positions)?,
        CompoundCommand::While(command) => {
            annotate_slice(parser, &mut command.condition, positions)?;
            annotate_slice(parser, &mut command.body, positions)?;
        }
        CompoundCommand::Until(command) => {
            annotate_slice(parser, &mut command.condition, positions)?;
            annotate_slice(parser, &mut command.body, positions)?;
        }
        CompoundCommand::Case(command) => annotate_cases(parser, &mut command.cases, positions)?,
        CompoundCommand::BraceGroup(commands) | CompoundCommand::Subshell(commands) => {
            annotate_slice(parser, commands, positions)?
        }
        CompoundCommand::Time(command) => {
            annotate_optional(parser, command.command.as_deref_mut(), positions)?
        }
        CompoundCommand::Coproc(command) => annotate_command(parser, &mut command.body, positions)?,
        CompoundCommand::Arithmetic(_) | CompoundCommand::Test(_) => {}
    }
    Ok(())
}

fn annotate_elifs(
    parser: &Parser<'_>,
    branches: &mut [(Vec<Command>, Vec<Command>)],
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    for (condition, body) in branches {
        annotate_slice(parser, condition, positions)?;
        annotate_slice(parser, body, positions)?;
    }
    Ok(())
}

fn annotate_list(
    parser: &Parser<'_>,
    list: &mut CommandList,
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    annotate_command(parser, &mut list.first, positions)?;
    for (_, command) in &mut list.rest {
        annotate_command(parser, command, positions)?;
    }
    Ok(())
}

fn annotate_if(
    parser: &Parser<'_>,
    command: &mut IfCommand,
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    annotate_slice(parser, &mut command.condition, positions)?;
    annotate_slice(parser, &mut command.then_branch, positions)?;
    annotate_elifs(parser, &mut command.elif_branches, positions)?;
    if let Some(commands) = &mut command.else_branch {
        annotate_slice(parser, commands, positions)?;
    }
    Ok(())
}

fn annotate_cases(
    parser: &Parser<'_>,
    cases: &mut [super::CaseItem],
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    for case in cases {
        annotate_slice(parser, &mut case.commands, positions)?;
    }
    Ok(())
}

fn annotate_optional(
    parser: &Parser<'_>,
    command: Option<&mut Command>,
    positions: &HashMap<usize, usize>,
) -> Result<()> {
    if let Some(command) = command {
        annotate_command(parser, command, positions)?;
    }
    Ok(())
}
