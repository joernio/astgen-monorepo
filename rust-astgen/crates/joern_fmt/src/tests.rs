mod bin_expr;
mod call_expr;
mod enum_decl;
mod fn_decl;
mod for_expr;
mod ident_pat;
mod impl_decl;
mod literal;
mod method_call_expr;
mod module;
mod name_ref;
mod path_expr;
mod record_expr;
mod self_param;
mod struct_decl;
mod trait_decl;
mod tuple_pat;
mod type_alias;

use crate::{
    ctor_type_full_names, fn_traits, for_exprs, implemented_traits, is_path, method_full_names,
    owner_full_names, supertraits, total_elements, type_full_names,
};
use ra_ap_hir::{Semantics, attach_db};
use ra_ap_ide_db::RootDatabase;
use ra_ap_syntax::{AstNode, algo::find_node_at_offset, ast};
use ra_ap_test_fixture::WithFixture;
use std::fmt::Debug;

#[track_caller]
fn check<N: AstNode, T: PartialEq + Debug>(
    ra_fixture: &str,
    resolve: impl FnOnce(&N, &Semantics<RootDatabase>) -> T,
    expected: T,
) {
    let (db, position) = RootDatabase::with_position(ra_fixture);
    let semantics = Semantics::new(&db);
    let source_file = semantics.parse(position.file_id);
    let node = find_node_at_offset::<N>(source_file.syntax(), position.offset).unwrap();
    let actual = attach_db(semantics.db, || resolve(&node, &semantics));
    assert_eq!(actual, expected);
}

#[track_caller]
fn check_fn_method_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        method_full_names::for_fn,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_call_method_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        method_full_names::for_call_expr,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_method_call_method_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        method_full_names::for_method_call,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_path_method_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        method_full_names::for_path_expr,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_path_ctor_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        ctor_type_full_names::for_path_expr,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_path_owner_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        owner_full_names::for_path_expr,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_record_method_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        method_full_names::for_record_expr,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_struct_method_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        method_full_names::for_struct,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_struct_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_struct,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_trait_supertraits(ra_fixture: &str, expected: Option<Vec<&str>>) {
    check(
        ra_fixture,
        supertraits::for_trait,
        expected.map(|names| names.into_iter().map(str::to_owned).collect()),
    );
}

#[track_caller]
fn check_call_has_self_receiver(ra_fixture: &str, expected: Option<bool>) {
    check(ra_fixture, method_full_names::has_self_receiver, expected);
}

#[track_caller]
fn check_ident_pat_is_path(ra_fixture: &str, expected: Option<bool>) {
    check(ra_fixture, is_path::for_ident_pat, expected);
}

#[track_caller]
fn check_struct_implemented_traits(ra_fixture: &str, expected: Option<Vec<&str>>) {
    check(
        ra_fixture,
        implemented_traits::for_struct,
        expected.map(|names| names.into_iter().map(str::to_owned).collect()),
    );
}

#[track_caller]
fn check_enum_implemented_traits(ra_fixture: &str, expected: Option<Vec<&str>>) {
    check(
        ra_fixture,
        implemented_traits::for_enum,
        expected.map(|names| names.into_iter().map(str::to_owned).collect()),
    );
}

#[track_caller]
fn check_call_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        |call: &ast::CallExpr, semantics| {
            type_full_names::for_expr(&ast::Expr::CallExpr(call.clone()), semantics)
        },
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_name_ref_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_name_ref,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_method_call_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        |method_call: &ast::MethodCallExpr, semantics| {
            type_full_names::for_expr(&ast::Expr::MethodCallExpr(method_call.clone()), semantics)
        },
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_ident_pat_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_ident_pat,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_impl_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_impl,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_enum_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_enum,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_path_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        |path: &ast::PathExpr, semantics| {
            type_full_names::for_expr(&ast::Expr::PathExpr(path.clone()), semantics)
        },
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_self_param_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_self_param,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_bin_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        |bin: &ast::BinExpr, semantics| {
            type_full_names::for_expr(&ast::Expr::BinExpr(bin.clone()), semantics)
        },
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_literal_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        |literal: &ast::Literal, semantics| {
            type_full_names::for_expr(&ast::Expr::Literal(literal.clone()), semantics)
        },
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_tuple_pat_total_elements(ra_fixture: &str, expected: Option<usize>) {
    check(ra_fixture, total_elements::for_tuple_pat, expected);
}

#[track_caller]
fn check_type_alias_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_type_alias,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_module_type_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        type_full_names::for_module,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_trait_type_full_name(ra_fixture: &str, expected: &str) {
    check(
        ra_fixture,
        type_full_names::for_trait,
        Some(expected.to_owned()),
    );
}

#[track_caller]
fn check_call_fn_trait(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        fn_traits::for_call_expr,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_for_into_iter_method_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        for_exprs::into_iter_method_full_name,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_for_iterator_type_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        for_exprs::iterator_type_full_name,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_for_next_method_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        for_exprs::next_method_full_name,
        expected.map(str::to_owned),
    );
}

#[track_caller]
fn check_for_item_type_full_name(ra_fixture: &str, expected: Option<&str>) {
    check(
        ra_fixture,
        for_exprs::item_type_full_name,
        expected.map(str::to_owned),
    );
}
