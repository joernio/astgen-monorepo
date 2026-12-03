//! Folders whose name starts with a dot (`.cache`, `.git`, `.venv`, ...) hold caches and tool state, never the
//! sources of the project, and can be huge. `rust_ast_gen` must not emit anything for the files in them.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use temp_dir::TempDir;

fn write(root: &Path, relative_path: &str, content: &str) {
    let path = root.join(relative_path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

/// Runs `rust_ast_gen` on `input` and lists the generated files, relative to `output`, with `/` as separator.
fn generated_files(input: &Path, output: &Path) -> Vec<String> {
    let result = Command::new(env!("CARGO_BIN_EXE_rust_ast_gen"))
        .arg("-i")
        .arg(input)
        .arg("-o")
        .arg(output)
        .arg("--no-sysroot")
        .output()
        .unwrap();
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

/// The crate in `.cache/vendored` is part of the project, and loaded as a path dependency, but still must not be
/// scanned.
fn write_project(root: &Path) {
    write(
        root,
        "Cargo.toml",
        "[package]\nname = \"hidden_folders\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n\
         [dependencies]\nvendored = { path = \".cache/vendored\" }\n",
    );
    write(
        root,
        "src/lib.rs",
        "pub mod a;\npub use vendored::vendored;\n",
    );
    write(root, "src/a.rs", "pub fn a() {}\n");
    write(root, "src/.cache/stray.rs", "pub fn stray() {}\n");
    write(root, ".cache/stray.rs", "pub fn stray() {}\n");
    write(root, ".cache/deep/stray.rs", "pub fn stray() {}\n");
    write(
        root,
        ".cache/vendored/Cargo.toml",
        "[package]\nname = \"vendored\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    );
    write(root, ".cache/vendored/src/lib.rs", "pub fn vendored() {}\n");
}

#[test]
fn never_scans_hidden_folders() {
    let root = TempDir::with_prefix("rust_ast_gen_hidden_folders_").unwrap();
    write_project(root.path());

    let files = generated_files(root.path(), &root.child("out"));

    assert_eq!(files, vec!["src/a.rs.json", "src/lib.rs.json"]);
}

#[test]
fn scans_the_input_directory_itself_if_it_is_hidden() {
    let root = TempDir::with_prefix("rust_ast_gen_hidden_folders_").unwrap();
    let input = root.child(".project");
    write_project(&input);

    let files = generated_files(&input, &root.child("out"));

    assert_eq!(files, vec!["src/a.rs.json", "src/lib.rs.json"]);
}
