//! The actual JSON shape we emit per Rust source file.

use crate::adjustments::{self, Adjustment};
use crate::format_args::{self, ImplicitFormatArg};
use crate::json_gen::syntax_kind_to_json_name;
use joern_fmt::{
    ctor_type_full_names, fn_traits, for_exprs, implemented_traits, is_path, method_full_names,
    owner_full_names, supertraits, total_elements, type_full_names,
};
use log::warn;
use ra_ap_hir::{CfgExpr, CfgOptions, Crate, HirFileId, Semantics, prettify_macro_expansion};
use ra_ap_ide_db::RootDatabase;
use ra_ap_ide_db::line_index::LineIndex;
use ra_ap_syntax::{
    AstNode, NodeOrToken, SyntaxElement, SyntaxKind, SyntaxNode, SyntaxToken, TextRange, ast,
    match_ast,
};
use rust_analyzer_ext::expansion_errors;
use serde::Serialize;

/// Per-file envelope wrapping the AST.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RustAstGenJsonFile {
    pub(crate) relative_file_path: String,
    pub(crate) full_file_path: String,
    pub(crate) content: String,
    // NB: we may scan a project with multiple crates, so we attach it to the file.
    // In joern this, together with `module_path`, shall give us the namespace_block
    // for this file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) crate_name: Option<String>,
    // The canonical module path for this file, excluding the crate name.
    // So, it's `None` when the file is the crate root module, or if it's
    // unresolvable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) module_path: Option<String>,
    pub(crate) loc: u32,
    pub(crate) children: Vec<RustAstGenJsonNode>,
}

/// A single node or token in the AST.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RustAstGenJsonNode {
    pub(crate) node_kind: String,
    pub(crate) range: RustAstGenJsonNodeRange,
    // When extracting text, prefer this when defined, otherwise substring with range.
    // Currently this is only used for macro-expanded nodes/tokens, which have no suitable range.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) method_full_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) type_full_name: Option<String>,
    // Only applicable when node_kind is Struct.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) implemented_traits: Option<Vec<String>>,
    // Only applicable when node_kind is Trait.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) supertraits: Option<Vec<String>>,
    // Only applicable when node_kind is MacroCall.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) macro_expansion: Option<Box<RustAstGenJsonNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) adjustments: Option<Vec<Adjustment>>,
    // Only applicable when node_kind is CallExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) has_self_receiver: Option<bool>,
    // Only applicable when node_kind is FormatArgsArg.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) format_spec: Option<String>,
    // Only applicable when node_kind is PathExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ctor_type_full_name: Option<String>,
    // Only applicable when node_kind is PathExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) owner_full_name: Option<String>,
    // Only applicable when node_kind is IdentPat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) is_path: Option<bool>,
    // Only applicable when node_kind is TuplePat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) total_elements: Option<usize>,
    // Only applicable when node_kind is CallExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) fn_trait: Option<String>,
    // Only applicable when node_kind is ForExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) for_expr_into_iter_method_full_name: Option<String>,
    // Only applicable when node_kind is ForExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) for_expr_iterator_type_full_name: Option<String>,
    // Only applicable when node_kind is ForExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) for_expr_next_method_full_name: Option<String>,
    // Only applicable when node_kind is ForExpr.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) for_expr_item_type_full_name: Option<String>,
    pub(crate) children: Vec<RustAstGenJsonNode>,
}

/// Source location range for a node/token.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RustAstGenJsonNodeRange {
    pub(crate) start_offset: u32,
    pub(crate) end_offset: u32,
    pub(crate) start_line: u32,
    pub(crate) start_column: u32,
}

impl RustAstGenJsonNodeRange {
    // NB: remember that macro expansion ranges are not meaningful in the JSON AST,
    // since they are expanded in a separate virtual file (which is not emitted.)
    // This is just a helper to build the JsonNodeRange.
    fn from_text_range(text_range: TextRange, line_index: &LineIndex) -> Self {
        let start = text_range.start();
        let end = text_range.end();
        let start_line_col = line_index.line_col(start);

        Self {
            start_offset: u32::from(start),
            end_offset: u32::from(end),
            start_line: start_line_col.line,
            start_column: start_line_col.col,
        }
    }

    fn empty() -> Self {
        Self {
            start_offset: 0,
            end_offset: 0,
            start_line: 0,
            start_column: 0,
        }
    }
}

impl RustAstGenJsonNode {
    // NB: we need the hir_file_id to know if the current node is coming from
    // a macro expansion. (Macros are expanded in a separate virtual file.)
    pub(crate) fn from_node(
        node: &SyntaxNode,
        hir_file_id: HirFileId,
        line_index: &LineIndex,
        semantics: &Semantics<RootDatabase>,
        target_crate: Crate,
        cfg_options: Option<&CfgOptions>,
    ) -> Self {
        let node_kind = syntax_kind_to_json_name(node.kind());
        let range = Self::make_range(node.text_range(), hir_file_id, line_index);
        let text = macro_text(node, hir_file_id, semantics, target_crate);
        let method_full_name = match_ast! {
            match node {
                ast::CallExpr(it) => method_full_names::for_call_expr(&it, semantics),
                ast::MethodCallExpr(it) => method_full_names::for_method_call(&it, semantics),
                ast::PathExpr(it) => method_full_names::for_path_expr(&it, semantics),
                ast::RecordExpr(it) => method_full_names::for_record_expr(&it, semantics),
                ast::Struct(it) => method_full_names::for_struct(&it, semantics),
                ast::Fn(it) => method_full_names::for_fn(&it, semantics),
                _ => None,
            }
        };
        let type_full_name = match_ast! {
            match node {
                ast::Expr(it) => type_full_names::for_expr(&it, semantics),
                ast::Enum(it) => type_full_names::for_enum(&it, semantics),
                ast::Struct(it) => type_full_names::for_struct(&it, semantics),
                ast::Impl(it) => type_full_names::for_impl(&it, semantics),
                ast::IdentPat(it) => type_full_names::for_ident_pat(&it, semantics),
                ast::SelfParam(it) => type_full_names::for_self_param(&it, semantics),
                ast::NameRef(it) => type_full_names::for_name_ref(&it, semantics),
                ast::TypeAlias(it) => type_full_names::for_type_alias(&it, semantics),
                ast::Module(it) => type_full_names::for_module(&it, semantics),
                ast::Trait(it) => type_full_names::for_trait(&it, semantics),
                _ => None,
            }
        };
        let implemented_traits = match_ast! {
            match node {
                ast::Struct(it) => implemented_traits::for_struct(&it, semantics),
                ast::Enum(it) => implemented_traits::for_enum(&it, semantics),
                _ => None,
            }
        };
        let supertraits = match_ast! {
            match node {
                ast::Trait(it) => supertraits::for_trait(&it, semantics),
                _ => None,
            }
        };
        let adjustments = match_ast! {
            match node {
                ast::Expr(it) => adjustments::adjustments_for_expr(&it, semantics),
                _ => None,
            }
        };
        let has_self_receiver = match_ast! {
            match node {
                ast::CallExpr(it) => method_full_names::has_self_receiver(&it, semantics),
                _ => None,
            }
        };
        let format_spec = match_ast! {
            match node {
                ast::FormatArgsArg(it) => format_args::format_spec(&it),
                _ => None,
            }
        };
        let ctor_type_full_name = match_ast! {
            match node {
                ast::PathExpr(it) => ctor_type_full_names::for_path_expr(&it, semantics),
                _ => None,
            }
        };
        let owner_full_name = match_ast! {
            match node {
                ast::PathExpr(it) => owner_full_names::for_path_expr(&it, semantics),
                _ => None,
            }
        };
        let is_path = match_ast! {
            match node {
                ast::IdentPat(it) => is_path::for_ident_pat(&it, semantics),
                _ => None,
            }
        };
        let total_elements = match_ast! {
            match node {
                ast::TuplePat(it) => total_elements::for_tuple_pat(&it, semantics),
                _ => None,
            }
        };
        let fn_trait = match_ast! {
            match node {
                ast::CallExpr(it) => fn_traits::for_call_expr(&it, semantics),
                _ => None,
            }
        };
        let for_expr_into_iter_method_full_name = match_ast! {
            match node {
                ast::ForExpr(it) => for_exprs::into_iter_method_full_name(&it, semantics),
                _ => None,
            }
        };
        let for_expr_iterator_type_full_name = match_ast! {
            match node {
                ast::ForExpr(it) => for_exprs::iterator_type_full_name(&it, semantics),
                _ => None,
            }
        };
        let for_expr_next_method_full_name = match_ast! {
            match node {
                ast::ForExpr(it) => for_exprs::next_method_full_name(&it, semantics),
                _ => None,
            }
        };
        let for_expr_item_type_full_name = match_ast! {
            match node {
                ast::ForExpr(it) => for_exprs::item_type_full_name(&it, semantics),
                _ => None,
            }
        };
        let implicit_format_args = match_ast! {
            match node {
                ast::FormatArgsExpr(it) => format_args::implicit_format_args(&it, semantics),
                _ => None,
            }
        }
        .unwrap_or_default();
        let macro_expansion = {
            let expansion = match_ast! {
                match node {
                    ast::MacroCall(it) => semantics.expand_macro_call(&it),
                    ast::Item(it) => semantics
                        .expand_attr_macro(&it)
                        .filter(|expanded| expanded.err.is_none())
                        .map(|expanded| expanded.value),
                    _ => None,
                }
            };
            expansion
                .filter(|expanded| {
                    let errors = expansion_errors(expanded.file_id, semantics);
                    if let Some(error) = errors.first() {
                        warn!(
                            "failed to parse macro expansion of `{}`: {}",
                            node.text().to_string().lines().next().unwrap_or_default(),
                            error
                        );
                    }
                    errors.is_empty()
                })
                .map(|expanded| {
                    Self::from_node(
                        &expanded.value,
                        expanded.file_id,
                        line_index,
                        semantics,
                        target_crate,
                        cfg_options,
                    )
                    .into()
                })
        };

        let mut children: Vec<_> = node
            .children_with_tokens()
            .filter(|child| !child.kind().is_trivia())
            .filter(|child| !is_cfg_inactive(child, cfg_options))
            .map(|node_or_token| match node_or_token {
                NodeOrToken::Node(child_node) => Self::from_node(
                    &child_node,
                    hir_file_id,
                    line_index,
                    semantics,
                    target_crate,
                    cfg_options,
                ),
                NodeOrToken::Token(child_token) => {
                    Self::from_token(&child_token, hir_file_id, line_index)
                }
            })
            .collect();

        for capture in implicit_format_args {
            children.push(mk_format_args_arg(capture));
        }

        Self {
            node_kind,
            range,
            text,
            macro_expansion,
            method_full_name,
            type_full_name,
            implemented_traits,
            supertraits,
            adjustments,
            has_self_receiver,
            format_spec,
            ctor_type_full_name,
            owner_full_name,
            is_path,
            total_elements,
            fn_trait,
            for_expr_into_iter_method_full_name,
            for_expr_iterator_type_full_name,
            for_expr_next_method_full_name,
            for_expr_item_type_full_name,
            children,
        }
    }

    pub(crate) fn from_token(
        token: &SyntaxToken,
        hir_file_id: HirFileId,
        line_index: &LineIndex,
    ) -> Self {
        let node_kind = syntax_kind_to_json_name(token.kind());
        let range = Self::make_range(token.text_range(), hir_file_id, line_index);
        let text = hir_file_id.is_macro().then(|| token.text().to_string());
        let children = vec![];

        Self {
            node_kind,
            range,
            text,
            children,
            macro_expansion: None,
            method_full_name: None,
            type_full_name: None,
            implemented_traits: None,
            supertraits: None,
            adjustments: None,
            has_self_receiver: None,
            format_spec: None,
            ctor_type_full_name: None,
            owner_full_name: None,
            is_path: None,
            total_elements: None,
            fn_trait: None,
            for_expr_into_iter_method_full_name: None,
            for_expr_iterator_type_full_name: None,
            for_expr_next_method_full_name: None,
            for_expr_item_type_full_name: None,
        }
    }

    // Inside a macro expansion, ranges are relative to the macro expansion file.
    // This gets worse as macros can expand into other macros.
    // So, macro-expanded nodes/tokens have empty ranges.
    fn make_range(
        text_range: TextRange,
        hir_file_id: HirFileId,
        line_index: &LineIndex,
    ) -> RustAstGenJsonNodeRange {
        if hir_file_id.is_macro() {
            RustAstGenJsonNodeRange::empty()
        } else {
            RustAstGenJsonNodeRange::from_text_range(text_range, line_index)
        }
    }

    fn mk_synthetic(
        kind: SyntaxKind,
        text: &str,
        type_full_name: Option<String>,
        children: Vec<RustAstGenJsonNode>,
    ) -> RustAstGenJsonNode {
        RustAstGenJsonNode {
            node_kind: syntax_kind_to_json_name(kind),
            range: RustAstGenJsonNodeRange::empty(),
            text: Some(text.to_owned()),
            method_full_name: None,
            type_full_name,
            implemented_traits: None,
            supertraits: None,
            macro_expansion: None,
            adjustments: None,
            has_self_receiver: None,
            format_spec: None,
            ctor_type_full_name: None,
            owner_full_name: None,
            is_path: None,
            total_elements: None,
            fn_trait: None,
            for_expr_into_iter_method_full_name: None,
            for_expr_iterator_type_full_name: None,
            for_expr_next_method_full_name: None,
            for_expr_item_type_full_name: None,
            children,
        }
    }
}

fn mk_format_args_arg(capture: ImplicitFormatArg) -> RustAstGenJsonNode {
    let ImplicitFormatArg {
        name,
        type_full_name,
        format_spec,
    } = capture;
    let ident = RustAstGenJsonNode::mk_synthetic(SyntaxKind::IDENT, &name, None, vec![]);
    let name_ref = RustAstGenJsonNode::mk_synthetic(
        SyntaxKind::NAME_REF,
        &name,
        type_full_name.clone(),
        vec![ident],
    );
    let path_segment =
        RustAstGenJsonNode::mk_synthetic(SyntaxKind::PATH_SEGMENT, &name, None, vec![name_ref]);
    let path = RustAstGenJsonNode::mk_synthetic(SyntaxKind::PATH, &name, None, vec![path_segment]);
    let path_expr =
        RustAstGenJsonNode::mk_synthetic(SyntaxKind::PATH_EXPR, &name, type_full_name, vec![path]);
    RustAstGenJsonNode {
        format_spec,
        ..RustAstGenJsonNode::mk_synthetic(
            SyntaxKind::FORMAT_ARGS_ARG,
            &name,
            None,
            vec![path_expr],
        )
    }
}

fn is_cfg_inactive(child: &SyntaxElement, cfg_options: Option<&CfgOptions>) -> bool {
    let (Some(cfg_options), NodeOrToken::Node(node)) = (cfg_options, child) else {
        return false;
    };

    // EXPR_STMT nodes don't have attrs, but their children might.
    // If an EXPR_STMT child is cfg-inactive, we must drop the entire EXPR_STMT, otherwise
    // we'd build an invalid EXPR_STMT AST.

    has_inactive_cfg_attr(node, cfg_options)
        || (ast::ExprStmt::can_cast(node.kind())
            && node
                .children()
                .any(|child| has_inactive_cfg_attr(&child, cfg_options)))
}

fn has_inactive_cfg_attr(node: &SyntaxNode, cfg_options: &CfgOptions) -> bool {
    node.children()
        .filter_map(ast::Attr::cast)
        .filter_map(|attr| match attr.meta()? {
            ast::Meta::CfgMeta(cfg_meta) => cfg_meta.cfg_predicate(),
            _ => None,
        })
        .any(|predicate| cfg_options.check(&CfgExpr::parse_from_ast(predicate)) == Some(false))
}

// Macro expansions are whitespace-stripped (via `node.text()`), but rust-analyzer
// provides `prettify_macro_expansion` for this purpose.
fn macro_text(
    node: &SyntaxNode,
    hir_file_id: HirFileId,
    semantics: &Semantics<RootDatabase>,
    target_crate: Crate,
) -> Option<String> {
    let macro_file = hir_file_id.macro_file()?;
    let span_map = macro_file.expansion_span_map(semantics.db);
    Some(
        prettify_macro_expansion(semantics.db, node.clone(), span_map, target_crate.into())
            .to_string(),
    )
}
