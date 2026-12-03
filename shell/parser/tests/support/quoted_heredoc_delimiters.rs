/// Quoted heredoc delimiter spellings and the terminator line GNU Bash 5.3.15
/// matches for each. Double quotes remove only `\"`, `\\`, `\$`, `` \` `` and
/// line continuations; single quotes keep every backslash.
const QUOTED_HEREDOC_DELIMITERS: [(&str, &str); 7] = [
    ("\"EO\\\nF\"", "EOF"),
    ("\"E\\\"OF\"", "E\"OF"),
    ("\"E\\\\OF\"", "E\\OF"),
    ("\"E\\$OF\"", "E$OF"),
    ("\"E\\`OF\"", "E`OF"),
    ("\"E\\qOF\"", "E\\qOF"),
    ("'E\\\"OF'", "E\\\"OF"),
];
