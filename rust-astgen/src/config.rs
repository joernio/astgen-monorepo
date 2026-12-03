use anyhow::{Context, Result, bail};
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
        };

        Ok(config)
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
