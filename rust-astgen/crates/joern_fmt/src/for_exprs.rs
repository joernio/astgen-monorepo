use super::rust_name_formatter::format_function_full_name;
use super::type_formatter;
use ra_ap_hir::{Function, LangItem, Semantics, Type};
use ra_ap_ide_db::RootDatabase;
use ra_ap_syntax::{AstNode, ast};

pub fn into_iter_method_full_name(
    for_expr: &ast::ForExpr,
    semantics: &Semantics<RootDatabase>,
) -> Option<String> {
    let module = semantics.scope(for_expr.syntax())?.module();
    let iterable_type = iterable_type(for_expr, semantics)?;
    let implements_into_iterator = iterator_type(for_expr, semantics).is_some();
    if !implements_into_iterator {
        return None;
    }
    let into_iter = Function::lang(
        semantics.db,
        module.krate(semantics.db),
        LangItem::IntoIterIntoIter,
    )?;
    let into_iter = rust_analyzer_ext::resolve_trait_method(iterable_type, into_iter, semantics)?;
    format_function_full_name(into_iter, semantics)
}

pub fn iterator_type_full_name(
    for_expr: &ast::ForExpr,
    semantics: &Semantics<RootDatabase>,
) -> Option<String> {
    let module = semantics.scope(for_expr.syntax())?.module();
    let iterator_type = iterator_type(for_expr, semantics)?;
    type_formatter::format_type(&iterator_type, module, semantics)
}

pub fn next_method_full_name(
    for_expr: &ast::ForExpr,
    semantics: &Semantics<RootDatabase>,
) -> Option<String> {
    let module = semantics.scope(for_expr.syntax())?.module();
    let iterator_type = iterator_type(for_expr, semantics)?;
    let next = Function::lang(
        semantics.db,
        module.krate(semantics.db),
        LangItem::IteratorNext,
    )?;
    let next = rust_analyzer_ext::resolve_trait_method(iterator_type, next, semantics)?;
    format_function_full_name(next, semantics)
}

pub fn item_type_full_name(
    for_expr: &ast::ForExpr,
    semantics: &Semantics<RootDatabase>,
) -> Option<String> {
    let module = semantics.scope(for_expr.syntax())?.module();
    let item_type = iterator_type(for_expr, semantics)?.iterator_item(semantics.db)?;
    type_formatter::format_type(&item_type, module, semantics)
}

fn iterable_type<'db>(
    for_expr: &ast::ForExpr,
    semantics: &Semantics<'db, RootDatabase>,
) -> Option<Type<'db>> {
    Some(semantics.type_of_expr(&for_expr.iterable()?)?.original())
}

fn iterator_type<'db>(
    for_expr: &ast::ForExpr,
    semantics: &Semantics<'db, RootDatabase>,
) -> Option<Type<'db>> {
    iterable_type(for_expr, semantics)?.into_iterator_iter(semantics.db)
}
