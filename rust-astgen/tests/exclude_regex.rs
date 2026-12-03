//! `--exclude-regex` skips the files and folders whose path relative to the input directory it matches as a whole.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use temp_dir::TempDir;

fn write(root: &Path, relative_path: &str, content: &str) {
    let path = root.join(relative_path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn run(input: &Path, output: &Path, exclude_regex: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_rust_ast_gen"));
    command
        .arg("-i")
        .arg(input)
        .arg("-o")
        .arg(output)
        .arg("--no-sysroot");
    if let Some(regex) = exclude_regex {
        command.arg("--exclude-regex").arg(regex);
    }
    command.output().unwrap()
}

/// Lists the generated files, relative to `output`, with `/` as separator.
fn generated_files(input: &Path, output: &Path, exclude_regex: Option<&str>) -> Vec<String> {
    let result = run(input, output, exclude_regex);
    assert!(
        result.status.success(),
        "rust_ast_gen failed\nstderr:\n{}",
        String::from_utf8_lossy(&result.stderr)
    );

    let mut files = Vec::new();
    collect(output, output, &mut files);
    files.sort();
    files
}

fn collect(root: &Path, dir: &Path, files: &mut Vec<String>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path: PathBuf = entry.unwrap().path();
        if path.is_dir() {
            collect(root, &path, files);
        } else {
            let relative = path.strip_prefix(root).unwrap();
            let parts: Vec<_> = relative.iter().map(|part| part.to_string_lossy()).collect();
            files.push(parts.join("/"));
        }
    }
}

fn write_project(root: &Path) {
    write(
        root,
        "Cargo.toml",
        "[package]\nname = \"exclude_regex\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    );
    write(
        root,
        "src/lib.rs",
        "pub mod a;\npub mod generated;\npub mod b;\n",
    );
    write(root, "src/a.rs", "pub fn a() {}\n");
    write(root, "src/b.rs", "pub fn b() {}\n");
    write(root, "src/generated/mod.rs", "pub mod deep;\n");
    write(root, "src/generated/deep.rs", "pub fn deep() {}\n");
}

#[test]
fn scans_everything_without_the_option() {
    let root = TempDir::with_prefix("rust_ast_gen_exclude_regex_").unwrap();
    write_project(root.path());

    let files = generated_files(root.path(), &root.child("out"), None);

    assert_eq!(
        files,
        vec![
            "src/a.rs.json",
            "src/b.rs.json",
            "src/generated/deep.rs.json",
            "src/generated/mod.rs.json",
            "src/lib.rs.json"
        ]
    );
}

#[test]
fn skips_everything_below_a_matching_folder() {
    let root = TempDir::with_prefix("rust_ast_gen_exclude_regex_").unwrap();
    write_project(root.path());

    let files = generated_files(
        root.path(),
        &root.child("out"),
        Some(r"(.*[/\\])?generated"),
    );

    assert_eq!(
        files,
        vec!["src/a.rs.json", "src/b.rs.json", "src/lib.rs.json"]
    );
}

#[test]
fn skips_a_matching_file() {
    let root = TempDir::with_prefix("rust_ast_gen_exclude_regex_").unwrap();
    write_project(root.path());

    let files = generated_files(root.path(), &root.child("out"), Some(r"src[/\\]b\.rs"));

    assert_eq!(
        files,
        vec![
            "src/a.rs.json",
            "src/generated/deep.rs.json",
            "src/generated/mod.rs.json",
            "src/lib.rs.json"
        ]
    );
}

#[test]
fn the_regex_has_to_match_the_whole_path() {
    let root = TempDir::with_prefix("rust_ast_gen_exclude_regex_").unwrap();
    write_project(root.path());

    let files = generated_files(root.path(), &root.child("out"), Some("generated"));

    assert_eq!(files.len(), 5, "{files:?}");
}

#[test]
fn rejects_an_invalid_regex() {
    let root = TempDir::with_prefix("rust_ast_gen_exclude_regex_").unwrap();
    write_project(root.path());

    let result = run(root.path(), &root.child("out"), Some("(unclosed"));

    assert!(!result.status.success());
    assert!(
        String::from_utf8_lossy(&result.stderr).contains("--exclude-regex"),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}
