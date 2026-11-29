//! The crate cannot change a mailbox: its sources hold no command that
//! stores, appends, expunges, copies, moves, deletes or selects, and call
//! no function of the IMAP library that does.

use std::fs;
use std::path::{Path, PathBuf};

/// Commands that change a mailbox, or open a folder so that reading it can
/// change it. A client that only reads sends none of them.
const COMMANDS: [&str; 14] = [
    "STORE",
    "APPEND",
    "EXPUNGE",
    "COPY",
    "MOVE",
    "DELETE",
    "SELECT",
    "CREATE",
    "RENAME",
    "SUBSCRIBE",
    "UNSUBSCRIBE",
    "CLOSE",
    "SETACL",
    "SETMETADATA",
];

/// The IMAP library's functions that send them.
const CALLS: [&str; 17] = [
    ".store(",
    ".uid_store(",
    ".append(",
    ".expunge(",
    ".uid_expunge(",
    ".copy(",
    ".uid_copy(",
    ".mv(",
    ".uid_mv(",
    ".delete(",
    ".select(",
    ".select_condstore(",
    ".create(",
    ".rename(",
    ".subscribe(",
    ".unsubscribe(",
    ".close(",
];

fn sources(dir: &Path, found: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).expect("the source directory is readable") {
        let path = entry.expect("an entry").path();
        if path.is_dir() {
            sources(&path, found);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            found.push(path);
        }
    }
}

/// A line of code without its comment: what the compiler sees of it.
fn code_of(line: &str) -> &str {
    line.split("//").next().unwrap_or("")
}

/// Whether `word` stands in `code` as a word of its own, in capitals as a command is written.
fn has_command(code: &str, word: &str) -> bool {
    code.match_indices(word).any(|(at, _)| {
        let before = code[..at].chars().next_back();
        let after = code[at + word.len()..].chars().next();
        let part_of_a_word =
            |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
        !part_of_a_word(before) && !part_of_a_word(after)
    })
}

#[test]
fn the_crate_sends_no_command_that_changes_a_mailbox() {
    let mut files = Vec::new();
    sources(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut files,
    );
    assert!(files.len() >= 4, "the sources were found: {files:?}");
    let mut offences = Vec::new();
    for file in &files {
        let text = fs::read_to_string(file).expect("a source file is readable");
        for (number, line) in text.lines().enumerate() {
            let code = code_of(line);
            for command in COMMANDS {
                if has_command(code, command) {
                    offences.push(format!("{}:{}: {command}", file.display(), number + 1));
                }
            }
            for call in CALLS {
                if code.contains(call) {
                    offences.push(format!("{}:{}: {call}", file.display(), number + 1));
                }
            }
        }
    }
    assert_eq!(offences, Vec::<String>::new());
}

#[test]
fn the_guard_catches_what_it_guards_against() {
    assert!(has_command(
        "inner.run_command(\"UID STORE 1 +FLAGS (\\\\Seen)\")",
        "STORE"
    ));
    assert!(has_command(
        "let command = format!(\"SELECT {folder}\");",
        "SELECT"
    ));
    assert!(has_command("\"EXPUNGE\"", "EXPUNGE"));
    // A word that only holds one, and a comment that names one, are not commands.
    assert!(!has_command("MailError::Closed", "CLOSE"));
    assert!(!has_command("#[derive(Clone, Copy)]", "COPY"));
    assert!(!has_command(
        code_of("    /// Opens a folder read-only (EXAMINE), never SELECT."),
        "SELECT"
    ));
    assert!(!has_command("const RESTORED: u32 = 1;", "STORE"));
}
