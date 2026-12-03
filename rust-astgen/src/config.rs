use anyhow::{Context, Result, bail};
use regex_lite::Regex;
use std::path::{Component, Path, PathBuf};

pub struct RustAstGenConfig {
    pub(crate) input_dir_full_path: PathBuf,
    pub(crate) output_dir_full_path: PathBuf,
    pub(crate) worker_threads: usize,
    // When false, skips sysroot discovery/loading.
    // It's faster but will not resolve std symbols.
    // Mainly useful for testing when std symbols are not needed.
    pub(crate) load_sysroot: bool,
    // When true, evaluate `#[cfg(...)]` and drop items whose cfg is inactive.
    pub(crate) resolve_cfg: bool,
    /// rustc target triple override; `None` uses the host target.
    pub(crate) target: Option<String>,
    /// Cargo features to enable on the workspace crate.
    pub(crate) features: Vec<String>,
    /// When true, do not enable default features on the workspace crate.
    pub(crate) no_default_features: bool,
    /// When true, pretty-print JSON output.
    pub(crate) pretty_print: bool,
    /// When true, run build scripts and expand proc-macros.
    pub(crate) expand_proc_macros: bool,
    /// Files and folders whose path relative to the input directory this matches as a whole are not processed.
    pub(crate) exclude_regex: Option<Regex>,
}

impl RustAstGenConfig {
    pub fn new(
        input_dir_full_path: PathBuf,
        output_dir_full_path: PathBuf,
        num_threads: usize,
        load_sysroot: bool,
        resolve_cfg: bool,
        target: Option<String>,
        features: Vec<String>,
        no_default_features: bool,
        pretty_print: bool,
        expand_proc_macros: bool,
    ) -> Result<Self> {
        Self::ensure_paths_are_absolute(&input_dir_full_path, &output_dir_full_path)?;

        let config = Self {
            input_dir_full_path,
            output_dir_full_path,
            worker_threads: num_threads,
            load_sysroot,
            resolve_cfg,
            target,
            features,
            no_default_features,
            pretty_print,
            expand_proc_macros,
            exclude_regex: None,
        };

        Ok(config)
    }

    /// Do not process files below a file or folder whose path relative to the input directory is matched as a whole
    /// by `regex`, with the path separator of the operating system. The empty regex excludes nothing.
    pub fn with_exclude_regex(mut self, regex: &str) -> Result<Self> {
        self.exclude_regex = if regex.is_empty() {
            None
        } else {
            Some(
                Regex::new(&format!("^(?:{regex})$"))
                    .with_context(|| format!("invalid --exclude-regex `{regex}`"))?,
            )
        };
        Ok(self)
    }

    /// Whether `file_path` is excluded by the regex of the user: the regex matches its path relative to the input
    /// directory, or the path of one of the folders in between, which excludes everything below them.
    pub(crate) fn is_excluded_by_regex(&self, file_path: &Path) -> bool {
        let Some(regex) = &self.exclude_regex else {
            return false;
        };
        let Ok(relative_path) =
            dunce::simplified(file_path).strip_prefix(&self.input_dir_full_path)
        else {
            return false;
        };

        relative_path
            .ancestors()
            .filter(|ancestor| !ancestor.as_os_str().is_empty())
            .any(|ancestor| regex.is_match(&ancestor.to_string_lossy()))
    }

    fn ensure_paths_are_absolute(input_path: &Path, output_path: &Path) -> Result<()> {
        if !input_path.is_absolute() {
            bail!("input path must be absolute: {}", input_path.display());
        }

        if !output_path.is_absolute() {
            bail!("output path must be absolute: {}", output_path.display());
        }

        Ok(())
    }

    pub(crate) fn relativize_input_file<'a>(&self, input_file_path: &'a Path) -> Result<&'a Path> {
        dunce::simplified(input_file_path)
            .strip_prefix(&self.input_dir_full_path)
            .with_context(|| {
                format!(
                    "not able to relativize {} under {}",
                    input_file_path.display(),
                    self.input_dir_full_path.display()
                )
            })
    }

    /// Whether `file_path` is below a hidden folder, i.e., a folder whose name starts with a dot (`.cache`, `.git`,
    /// `.venv`, ...), between the input directory and the file. Such folders hold caches and tool state, never the
    /// sources of the project, and can be huge. The input directory itself, and the folders above it, do not count:
    /// pointing the input to a hidden folder explicitly is the way to scan it.
    pub(crate) fn is_in_hidden_folder(&self, file_path: &Path) -> bool {
        let Ok(relative_path) =
            dunce::simplified(file_path).strip_prefix(&self.input_dir_full_path)
        else {
            return false;
        };

        relative_path
            .parent()
            .into_iter()
            .flat_map(Path::components)
            .any(|component| match component {
                Component::Normal(name) => name.to_string_lossy().starts_with('.'),
                _ => false,
            })
    }

    pub(crate) fn make_output_path_for_input_file(
        &self,
        input_file_path: &Path,
    ) -> Result<PathBuf> {
        let relative_to_input_path = self.relativize_input_file(input_file_path)?;

        let output_file_full_path = self
            .output_dir_full_path
            .join(relative_to_input_path)
            .with_added_extension("json");

        Ok(output_file_full_path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(unix)]
    fn test_is_excluded_by_regex() -> Result<()> {
        let config = |regex: &str| {
            RustAstGenConfig::new(
                PathBuf::from("/input"),
                PathBuf::from("/output"),
                1,
                true,
                false,
                None,
                vec![],
                false,
                false,
                true,
            )?
            .with_exclude_regex(regex)
        };

        let generated = config("(.*/)?generated")?;
        assert!(generated.is_excluded_by_regex(Path::new("/input/generated/lib.rs")));
        assert!(generated.is_excluded_by_regex(Path::new("/input/src/generated/deep/lib.rs")));
        assert!(!generated.is_excluded_by_regex(Path::new("/input/src/generated_not/lib.rs")));
        assert!(!generated.is_excluded_by_regex(Path::new("/input/src/lib.rs")));
        assert!(!generated.is_excluded_by_regex(Path::new("/other/generated/lib.rs")));

        let file = config("src/lib\\.rs")?;
        assert!(file.is_excluded_by_regex(Path::new("/input/src/lib.rs")));
        assert!(!file.is_excluded_by_regex(Path::new("/input/src/lib.rs.bak")));

        // the regex has to match the whole path
        assert!(!config("lib")?.is_excluded_by_regex(Path::new("/input/lib.rs")));
        assert!(!config("")?.is_excluded_by_regex(Path::new("/input/lib.rs")));
        assert!(config("(unclosed").is_err());

        Ok(())
    }

    #[test]
    #[cfg(unix)]
    fn test_is_in_hidden_folder() -> Result<()> {
        let config = RustAstGenConfig::new(
            PathBuf::from("/home/user/.project"),
            PathBuf::from("/output"),
            1,
            true,
            false,
            None,
            vec![],
            false,
            false,
            true,
        )?;

        assert!(!config.is_in_hidden_folder(Path::new("/home/user/.project/main.rs")));
        assert!(!config.is_in_hidden_folder(Path::new("/home/user/.project/src/main.rs")));
        assert!(!config.is_in_hidden_folder(Path::new("/home/user/.project/src/.hidden.rs")));
        assert!(config.is_in_hidden_folder(Path::new("/home/user/.project/.cache/lib.rs")));
        assert!(
            config.is_in_hidden_folder(Path::new("/home/user/.project/src/.cache/deep/lib.rs"))
        );
        assert!(!config.is_in_hidden_folder(Path::new("/home/user/.other/.cache/lib.rs")));

        Ok(())
    }

    #[test]
    #[cfg(unix)]
    fn test_make_output_path_for_input_file_success_unix() -> Result<()> {
        let input_dir = PathBuf::from("/input");
        let output_dir = PathBuf::from("/output");
        let config = RustAstGenConfig::new(
            input_dir.clone(),
            output_dir.clone(),
            1,
            true,
            false,
            None,
            vec![],
            false,
            false,
            true,
        )?;

        let input_file = input_dir.join("subdir").join("file.rs");
        let output_file = config.make_output_path_for_input_file(&input_file)?;

        let expected_output_file = output_dir.join("subdir").join("file.rs.json");
        assert_eq!(output_file, expected_output_file);

        Ok(())
    }

    #[test]
    #[cfg(windows)]
    fn test_make_output_path_for_input_file_success_windows() -> Result<()> {
        let input_dir = PathBuf::from(r"C:\input");
        let output_dir = PathBuf::from(r"C:\output");
        let config = RustAstGenConfig::new(
            input_dir.clone(),
            output_dir.clone(),
            1,
            true,
            false,
            None,
            vec![],
            false,
            false,
            true,
        )?;

        let input_file = input_dir.join("subdir").join("file.rs");
        let output_file = config.make_output_path_for_input_file(&input_file)?;

        let expected_output_file = output_dir.join("subdir").join("file.rs.json");
        assert_eq!(output_file, expected_output_file);

        Ok(())
    }

    #[test]
    #[cfg(windows)]
    // On Windows, we may get paths starting with `\\?\` (UNC path), which might
    // cause problems when collecting input files. This is mainly to assert our
    // canonicalization of paths works correctly - using dunce for that.
    fn test_make_output_path_for_verbatim_input_file_windows() -> Result<()> {
        let input_dir = PathBuf::from(r"C:\input");
        let output_dir = PathBuf::from(r"C:\output");
        let config = RustAstGenConfig::new(
            input_dir,
            output_dir.clone(),
            1,
            true,
            false,
            None,
            vec![],
            false,
            false,
            true,
        )?;

        let input_file = PathBuf::from(r"\\?\C:\input\subdir\file.rs");
        let output_file = config.make_output_path_for_input_file(&input_file)?;

        let expected_output_file = output_dir.join("subdir").join("file.rs.json");
        assert_eq!(output_file, expected_output_file);

        Ok(())
    }

    #[test]
    #[cfg(unix)]
    fn test_make_output_path_for_input_file_not_under_input_dir_unix() -> Result<()> {
        let input_dir = PathBuf::from("/input");
        let output_dir = PathBuf::from("/output");
        let config = RustAstGenConfig::new(
            input_dir,
            output_dir,
            1,
            true,
            false,
            None,
            vec![],
            false,
            false,
            true,
        )?;

        let other_file = PathBuf::from("/other/file.rs");
        let result = config.make_output_path_for_input_file(&other_file);

        assert!(result.is_err());
        let error_message = format!("{}", result.unwrap_err());
        assert!(error_message.contains("not able to relativize"));

        Ok(())
    }

    #[test]
    #[cfg(windows)]
    fn test_make_output_path_for_input_file_not_under_input_dir_windows() -> Result<()> {
        let input_dir = PathBuf::from(r"C:\input");
        let output_dir = PathBuf::from(r"C:\output");
        let config = RustAstGenConfig::new(
            input_dir,
            output_dir,
            1,
            true,
            false,
            None,
            vec![],
            false,
            false,
            true,
        )?;

        let other_file = PathBuf::from(r"C:\other\file.rs");
        let result = config.make_output_path_for_input_file(&other_file);

        assert!(result.is_err());
        let error_message = format!("{}", result.unwrap_err());
        assert!(error_message.contains("not able to relativize"));

        Ok(())
    }
}
